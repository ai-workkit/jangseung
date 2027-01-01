//! 실행 파일 시험: 이 컴퓨터의 desk와 명령이 붙는 유닉스 소켓(ADR-380). 두 모드(Node 앞단, `--engine rust`)가 같은 규칙을 지키는지 본다
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_jangseung-server");
const TOKEN: &str = "b_studio_local";

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mode {
    Node,
    Rust,
}

const MODES: [Mode; 2] = [Mode::Node, Mode::Rust];

struct Server {
    child: Child,
    mode: Mode,
    /// 떴다는 줄의 주소. 뜨지 못했으면 없다
    address: Option<String>,
}

impl Server {
    fn start(mode: Mode, home: &Path, extra: &[&str]) -> Server {
        let mut command = Command::new(BIN);
        command.env_clear().env("HOME", home).env("PATH", std::env::var_os("PATH").unwrap()).env("JANGSEUNG_SESSIONS_DIR", home.join("sessions")).env("FAKE_NODE_PID_FILE", home.join("node.pid"));
        command.arg("--lock-file").arg(home.join("studio.lock")).arg("--public-socket").args(extra);
        if !extra.contains(&"--no-tcp") {
            command.args(["--port", "0"]);
        }
        match mode {
            Mode::Rust => command.args(["--engine", "rust"]),
            Mode::Node => command.args(["--", "node"]).arg(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fake_node.mjs")),
        };
        let mut child = command.stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let address = lines.map_while(Result::ok).find_map(|line| line.strip_prefix("jangseung 서버가 떴습니다: ").map(str::to_owned));
        Server { child, mode, address }
    }

    fn stop(mut self) {
        unsafe { libc::kill(self.child.id() as i32, libc::SIGTERM) };
        assert!(self.child.wait().unwrap().success(), "{:?}", self.mode);
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn home() -> tempfile::TempDir {
    let home = tempfile::Builder::new().prefix("bsp").tempdir_in("/tmp").unwrap();
    let launch = home.path().join(".cache/jangseung/launch");
    std::fs::create_dir_all(&launch).unwrap();
    std::fs::set_permissions(&launch, std::fs::Permissions::from_mode(0o700)).unwrap();
    // 가짜 Node는 토큰을 만들지 않는다. 진짜 Node와 같은 자리에 둔다(rust 엔진은 뜰 때 새 값으로 바꾼다)
    std::fs::write(launch.join("local-token"), format!("{}\n", "a".repeat(64))).unwrap();
    std::fs::set_permissions(launch.join("local-token"), std::fs::Permissions::from_mode(0o600)).unwrap();
    home
}

fn token(home: &Path) -> String {
    std::fs::read_to_string(home.join(".cache/jangseung/launch/local-token")).unwrap().trim().to_owned()
}

fn socket(home: &Path) -> PathBuf {
    home.join(".cache/jangseung/launch/run/jangseung.sock")
}

fn ask(mut stream: impl Read + Write, request: &str, headers: &str) -> String {
    write!(stream, "{request} HTTP/1.1\r\n{headers}Connection: close\r\n\r\n").unwrap();
    let mut text = String::new();
    let _ = stream.read_to_string(&mut text);
    text
}

fn status(response: &str) -> &str {
    response.split(' ').nth(1).unwrap_or("없음")
}

#[test]
fn 소켓으로_온_요청도_포트로_온_요청과_똑같이_권한을_본다() {
    for mode in MODES {
        let home = home();
        let server = Server::start(mode, home.path(), &[]);
        let port: u16 = server.address.as_deref().unwrap().rsplit(':').next().unwrap().parse().unwrap();
        let good = format!("Cookie: {TOKEN}={}\r\n", token(home.path()));
        let cases = [
            ("GET /api/health", "Host: localhost\r\n".to_owned(), "200"),
            // 소켓으로 왔다는 것만으로는 아무것도 주지 않는다
            ("GET /api/sessions", "Host: localhost\r\n".to_owned(), "403"),
            ("GET /api/sessions", format!("Host: localhost\r\nCookie: {TOKEN}={}\r\n", "0".repeat(64)), "403"),
            ("GET /api/sessions", format!("Host: localhost\r\n{good}"), "200"),
            // Host와 Origin을 읽는 검사도 그대로다
            ("GET /api/sessions", format!("Host: evil.example\r\n{good}"), "403"),
            ("POST /api/sessions", format!("Host: localhost\r\nOrigin: https://evil.example\r\nContent-Length: 0\r\n{good}"), "403"),
        ];
        for (request, headers, expected) in &cases {
            let by_port = ask(TcpStream::connect(("127.0.0.1", port)).unwrap(), request, headers);
            let by_socket = ask(UnixStream::connect(socket(home.path())).unwrap(), request, headers);
            assert_eq!((status(&by_port), status(&by_socket)), (*expected, *expected), "{mode:?} {request} {headers}\n{by_socket}");
        }
        server.stop();
    }
}

#[test]
fn 포트를_닫으면_소켓으로만_답한다() {
    for mode in MODES {
        let home = home();
        let server = Server::start(mode, home.path(), &["--no-tcp"]);
        assert_eq!(server.address, Some(format!("unix:{}", socket(home.path()).display())), "{mode:?}");
        let pid = server.child.id().to_string();
        let open = Command::new("lsof").args(["-nP", "-a", "-p", &pid, "-iTCP"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&open.stdout), "", "{mode:?}: 연 포트가 있다");
        assert_eq!(status(&ask(UnixStream::connect(socket(home.path())).unwrap(), "GET /api/health", "Host: localhost\r\n")), "200");
        server.stop();
    }
}

#[test]
fn 소켓은_나만_쓰고_끝나면_지우며_강제로_죽은_뒤에도_다시_뜬다() {
    for mode in MODES {
        let home = home();
        let path = socket(home.path());
        let mode_of = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let mut first = Server::start(mode, home.path(), &["--no-tcp"]);
        assert_eq!((mode_of(&path), mode_of(path.parent().unwrap())), (0o600, 0o700), "{mode:?}");
        first.child.kill().unwrap();
        first.child.wait().unwrap();
        assert!(path.exists(), "강제로 죽으면 소켓 파일이 남는다");
        assert!(UnixStream::connect(&path).is_err());
        let second = Server::start(mode, home.path(), &["--no-tcp"]);
        assert_eq!(status(&ask(UnixStream::connect(&path).unwrap(), "GET /api/health", "Host: localhost\r\n")), "200", "{mode:?}");
        second.stop();
        assert!(!path.exists(), "{mode:?}");
    }
}

#[test]
fn 이미_서버가_있으면_둘째는_소켓도_토큰도_건드리지_않는다() {
    for mode in MODES {
        let home = home();
        let first = Server::start(mode, home.path(), &["--no-tcp"]);
        let before = token(home.path());
        let second = Server::start(mode, home.path(), &["--no-tcp"]);
        assert_eq!(second.address, None, "{mode:?}");
        assert_eq!(token(home.path()), before);
        assert_eq!(status(&ask(UnixStream::connect(socket(home.path())).unwrap(), "GET /api/health", "Host: localhost\r\n")), "200", "{mode:?}");
        first.stop();
    }
}

#[test]
fn 소켓_자리에_링크나_파일이_있으면_서버가_되지_않고_그것을_건드리지_않는다() {
    for mode in MODES {
        for link in [true, false] {
            let home = home();
            let path = socket(home.path());
            std::fs::create_dir(path.parent().unwrap()).unwrap();
            std::fs::set_permissions(path.parent().unwrap(), std::fs::Permissions::from_mode(0o700)).unwrap();
            let outside = home.path().join("outside");
            std::fs::write(&outside, "내 파일").unwrap();
            if link {
                std::os::unix::fs::symlink(&outside, &path).unwrap();
            } else {
                std::fs::write(&path, "내 파일").unwrap();
            }
            let server = Server::start(mode, home.path(), &["--no-tcp"]);
            assert_eq!(server.address, None, "{mode:?} {link}");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "내 파일");
            assert!(!home.path().join("node.pid").exists(), "Node를 띄우기 전에 멈춘다");
        }
    }
}

#[tokio::test]
async fn 다른_사용자의_연결은_답하지_않고_끊는다() {
    use jangseung_server::proxy;
    let home = home();
    let uid = unsafe { libc::geteuid() };
    for (allowed, expected) in [(uid, "502"), (uid + 1, "없음")] {
        let path = home.path().join(format!("{allowed}.sock"));
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let task = tokio::spawn(proxy::serve_unix(listener, proxy::router("/없는/node.sock", proxy::AuthGate::disabled()), std::future::pending(), allowed));
        let response = tokio::task::spawn_blocking(move || ask(UnixStream::connect(path).unwrap(), "GET /", "Host: localhost\r\n")).await.unwrap();
        assert_eq!(status(&response), expected, "{response}");
        task.abort();
    }
}
