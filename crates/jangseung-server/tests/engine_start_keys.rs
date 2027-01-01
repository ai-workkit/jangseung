//! 시작 창(폴더 신뢰 등)에 보내는 키(`TerminalCore::write_start_keys`, #1873, ADR-352). Node `session-terminal-start-keys.test.ts`와 같은 규칙을 본다.
//! 막는 검사다: 확인을 하나라도 빼면 아래 시험 가운데 하나가 실패해야 한다. 가짜 PTY만 쓰고 시계는 시험이 돌린다.
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jangseung_server::engine::terminal_core::{BoxFut, Foreground, OpenOptions, PtyHandle, SizeRequest, TerminalBackend, TerminalCore, TerminalError, TerminalTarget};

const UP: &str = "\x1b[A";
const DOWN: &str = "\x1b[B";
const ENTER: &str = "\r";
const OPENED_AT: u64 = 1_000_000;
const PENDING: u64 = 8_000;

type Hook = Box<dyn Fn() + Send + Sync>;

#[derive(Default)]
struct Shared {
    written: Mutex<Vec<String>>,
    foreground: Mutex<Option<Foreground>>,
    asked: AtomicUsize,
    /// 앞 프로세스를 읽는 사이에 일어나는 일
    while_asking: Mutex<Option<Hook>>,
    /// 다음 쓰기가 PTY에 닿기 직전에 한 번 일어나는 일
    before_write: Mutex<Option<Hook>>,
    /// 키를 쓴 직후에 일어나는 일
    after_write: Mutex<Option<Hook>>,
    write_fails: Mutex<bool>,
    on_exit: Mutex<Option<Arc<dyn Fn(Option<i32>) + Send + Sync>>>,
}

struct Term(Arc<Shared>);

impl PtyHandle for Term {
    fn write(&self, data: &[u8]) -> std::io::Result<()> {
        if *self.0.write_fails.lock().unwrap() {
            return Err(std::io::Error::other("쓰지 못함"));
        }
        let before = self.0.before_write.lock().unwrap().take();
        if let Some(hook) = before {
            hook();
        }
        self.0.written.lock().unwrap().push(String::from_utf8(data.to_vec()).unwrap());
        if let Some(hook) = self.0.after_write.lock().unwrap().as_ref() {
            hook();
        }
        Ok(())
    }
    fn resize(&self, _cols: u16, _rows: u16) -> std::io::Result<()> {
        Ok(())
    }
    fn close(&self) {}
}

struct Backend(Arc<Shared>);

impl TerminalBackend for Backend {
    fn prepare<'a>(&'a self, _target: &'a TerminalTarget, _gateway: Option<&'a str>) -> BoxFut<'a, Result<String, String>> {
        Box::pin(async { Ok("place".to_owned()) })
    }
    fn open<'a>(&'a self, _place: &'a str, options: OpenOptions) -> BoxFut<'a, Result<Arc<dyn PtyHandle>, String>> {
        *self.0.on_exit.lock().unwrap() = Some(options.on_exit.clone());
        Box::pin(async { Ok(Arc::new(Term(self.0.clone())) as Arc<dyn PtyHandle>) })
    }
    fn remove<'a>(&'a self, _sandbox_id: &'a str) -> BoxFut<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    fn reachable<'a>(&'a self, _place: &'a str) -> BoxFut<'a, bool> {
        Box::pin(async { true })
    }
    fn unreachable_message(&self) -> String {
        "닿지 못함".to_owned()
    }
    fn accepts_initial_prompt(&self) -> bool {
        true
    }
    fn foreground(&self, _place: &str, _handle: &Arc<dyn PtyHandle>) -> Foreground {
        self.0.asked.fetch_add(1, Ordering::SeqCst);
        let asking = self.0.while_asking.lock().unwrap().take();
        if let Some(hook) = asking {
            hook();
        }
        self.0.foreground.lock().unwrap().unwrap_or(Foreground::Unknown)
    }
}

struct World {
    core: TerminalCore,
    clock: Arc<AtomicU64>,
    shared: Arc<Shared>,
}

impl World {
    /// 첫 요청으로 연 터미널. 시계는 시작 창 판정이 막 참이 된 때(연 뒤 8초)다
    async fn new(foreground: Foreground) -> World {
        Self::with(foreground, Some("주문 화면 고쳐 줘")).await
    }

    async fn with(foreground: Foreground, prompt: Option<&str>) -> World {
        let clock = Arc::new(AtomicU64::new(OPENED_AT));
        let read = clock.clone();
        let world = World { core: TerminalCore::new(Arc::new(move || read.load(Ordering::SeqCst)), Arc::new(|| {})), clock, shared: Arc::default() };
        *world.shared.foreground.lock().unwrap() = Some(foreground);
        world.open(prompt).await;
        world.at(PENDING);
        world
    }

    async fn open(&self, prompt: Option<&str>) {
        let target = TerminalTarget { sandbox_id: "sb".to_owned(), root: "/work".to_owned(), ..Default::default() };
        self.core.open("s", Arc::new(target), SizeRequest::default(), Arc::new(Backend(self.shared.clone())), prompt.map(str::to_owned)).await.unwrap();
    }

    /// 처음 연 때에서 `later`밀리초 지난 때로 시계를 둔다
    fn at(&self, later: u64) {
        self.clock.store(OPENED_AT + later, Ordering::SeqCst);
    }

    async fn send(&self, keys: &[&str]) -> Result<usize, TerminalError> {
        self.core.write_start_keys("s", &keys.iter().map(|key| (*key).to_owned()).collect::<Vec<_>>(), Duration::ZERO).await
    }

    async fn refused(&self, keys: &[&str], status: u16, part: &str) {
        let error = self.send(keys).await.expect_err("보내면 안 된다");
        assert!(error.status == status && error.message.contains(part), "{keys:?}: {error:?}");
    }

    fn written(&self) -> Vec<String> {
        self.shared.written.lock().unwrap().clone()
    }
}

#[tokio::test]
async fn 시작_창이고_앞이_우리_cli면_옮기는_키와_답하는_키_하나를_보낸다() {
    let world = World::new(Foreground::Cli).await;
    assert_eq!(world.send(&[DOWN, ENTER]).await.unwrap(), 2);
    assert_eq!(world.written(), [DOWN, ENTER]);
}

#[tokio::test]
async fn 상태가_시작_창을_알리기_전에는_보내지_않는다() {
    let world = World::new(Foreground::Cli).await;
    world.at(PENDING - 1);
    world.refused(&[DOWN], 409, "시작 창을 기다리는 터미널이 아닙니다").await;
    world.at(PENDING);
    world.send(&[DOWN]).await.unwrap();
    assert_eq!(world.written(), [DOWN]);
}

#[tokio::test]
async fn 받지_않는_묶음은_아무것도_쓰지_않고_400이다() {
    let world = World::new(Foreground::Cli).await;
    for keys in [&["r", "m", ENTER][..], &["ls\r"], &["\x03"], &["\x1b[200~ls\x1b[201~"], &[DOWN, "0"]] {
        world.refused(keys, 400, "방향키").await;
    }
    world.refused(&[ENTER, UP, ENTER], 400, "맨 끝").await;
    world.refused(&[], 400, "보낼 키").await;
    assert!(world.written().is_empty());
    assert_eq!(world.shared.asked.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn 답한_뒤에는_새로_연_터미널에서만_다시_받는다() {
    let world = World::new(Foreground::Cli).await;
    world.send(&[DOWN, ENTER]).await.unwrap();
    world.at(PENDING + 1_000);
    world.refused(&[UP], 409, "이미 답하는 키").await;
    world.refused(&[ENTER], 409, "이미 답하는 키").await;
    assert_eq!(world.written(), [DOWN, ENTER]);
    world.core.close("s");
    world.open(Some("다시")).await;
    world.at(PENDING * 2 + 1_000);
    world.send(&[ENTER]).await.unwrap();
    assert_eq!(world.written(), [DOWN, ENTER, ENTER]);
}

#[tokio::test]
async fn 답하는_키를_쓰다_실패해도_다시_보내지_않는다() {
    let world = World::new(Foreground::Cli).await;
    *world.shared.write_fails.lock().unwrap() = true;
    world.refused(&[ENTER], 500, "쓰지 못함").await;
    *world.shared.write_fails.lock().unwrap() = false;
    world.refused(&[ENTER], 409, "이미 답하는 키").await;
    assert!(world.written().is_empty());
}

#[tokio::test]
async fn 앞이_셸이거나_모르면_보내지_않는다() {
    for (foreground, part) in [(Foreground::Shell, "셸이 있습니다"), (Foreground::Other, "확인하지 못했습니다"), (Foreground::Unknown, "확인하지 못했습니다")] {
        let world = World::new(foreground).await;
        world.refused(&[UP], 409, part).await;
        world.refused(&[ENTER], 409, part).await;
        assert!(world.written().is_empty(), "{foreground:?}");
    }
}

#[tokio::test]
async fn 키마다_다시_보고_앞에_보낸_수를_알린다() {
    let world = World::new(Foreground::Cli).await;
    let shared = world.shared.clone();
    *world.shared.after_write.lock().unwrap() = Some(Box::new(move || *shared.foreground.lock().unwrap() = Some(Foreground::Shell)));
    world.refused(&[DOWN, UP, ENTER], 409, "(앞의 키 1개는 보냈습니다)").await;
    assert_eq!(world.written(), [DOWN]);
}

#[tokio::test]
async fn cli가_떴거나_첫_요청_없이_열었거나_열지_않았으면_보내지_않는다() {
    let world = World::new(Foreground::Cli).await;
    world.core.note_cli("s", true);
    world.refused(&[ENTER], 409, "CLI가 떠 있습니다").await;
    let plain = World::with(Foreground::Cli, None).await;
    plain.at(PENDING * 10);
    plain.refused(&[ENTER], 409, "시작 창을 기다리는 터미널이 아닙니다").await;
    assert!(world.written().is_empty() && plain.written().is_empty());
    let keys = [ENTER.to_owned()];
    assert_eq!(world.core.write_start_keys("없는-세션", &keys, Duration::ZERO).await.unwrap_err().status, 409);
}

#[tokio::test]
async fn 끝난_터미널의_앞_프로세스는_묻지_않는다() {
    let world = World::new(Foreground::Cli).await;
    let exit = world.shared.on_exit.lock().unwrap().clone().unwrap();
    exit(Some(0));
    world.refused(&[ENTER], 409, "열려 있지 않습니다").await;
    assert_eq!(world.shared.asked.load(Ordering::SeqCst), 0);
}

const HUMAN: &str = "사람이 이 터미널에 직접 입력했습니다";

#[tokio::test]
async fn 사람이_입력한_시작_창에는_보내지_않고_새로_연_터미널에서는_다시_받는다() {
    for typed in [ENTER, "2", DOWN, "x", "\x1b", "\x1b[1;2R", "\x1b[0n\r"] {
        let world = World::new(Foreground::Cli).await;
        world.at(1_000);
        world.core.write("s", typed).unwrap();
        world.at(PENDING);
        world.refused(&[UP], 409, HUMAN).await;
        world.refused(&[ENTER], 409, HUMAN).await;
        assert_eq!(world.written(), [typed]);
        world.core.close("s");
        world.open(Some("다시")).await;
        world.at(PENDING * 2);
        world.send(&[ENTER]).await.unwrap();
        assert_eq!(world.written(), [typed, ENTER]);
    }
}

#[tokio::test]
async fn 묶음을_보내는_중에_사람이_입력하면_다음_키부터_멈춘다() {
    let world = World::new(Foreground::Cli).await;
    let (core, shared) = (world.core.clone(), world.shared.clone());
    // 첫 키를 쓴 뒤, 둘째 키의 앞 프로세스를 묻는 사이에 입력한다
    *world.shared.after_write.lock().unwrap() = Some(Box::new(move || {
        let core = core.clone();
        shared.while_asking.lock().unwrap().get_or_insert_with(|| Box::new(move || core.write("s", UP).unwrap()));
    }));
    world.refused(&[DOWN, DOWN, ENTER], 409, "(앞의 키 1개는 보냈습니다)").await;
    world.refused(&[ENTER], 409, HUMAN).await;
    assert_eq!(world.written(), [DOWN, UP]);
}

#[tokio::test]
async fn 사람의_입력은_쓰기에_실패해도_세고_저절로_한_답과_크기는_세지_않는다() {
    let world = World::new(Foreground::Cli).await;
    world.core.write("s", "\x1b[?1;2c\x1b[12;40R").unwrap();
    world.core.resize("s", SizeRequest { cols: Some(100.0), rows: Some(30.0) }).unwrap();
    world.send(&[DOWN]).await.unwrap();
    *world.shared.write_fails.lock().unwrap() = true;
    assert!(world.core.write("s", ENTER).is_err());
    *world.shared.write_fails.lock().unwrap() = false;
    world.refused(&[ENTER], 409, HUMAN).await;
}

/// 마지막 확인과 쓰기 사이에 사람의 입력이 끼면 키가 그 뒤에 들어간다: 둘은 한 줄로 서야 한다
#[tokio::test]
async fn 키를_쓰는_동안_온_사람의_입력은_그_키_뒤에_들어간다() {
    let world = World::new(Foreground::Cli).await;
    let core = world.core.clone();
    let typing: Arc<Mutex<Option<std::thread::JoinHandle<()>>>> = Arc::default();
    let started = typing.clone();
    *world.shared.before_write.lock().unwrap() = Some(Box::new(move || {
        let core = core.clone();
        *started.lock().unwrap() = Some(std::thread::spawn(move || core.write("s", "x").unwrap()));
        std::thread::sleep(Duration::from_millis(100));
    }));
    world.send(&[ENTER]).await.unwrap();
    typing.lock().unwrap().take().unwrap().join().unwrap();
    assert_eq!(world.written(), [ENTER, "x"]);
}

/// Node는 확인과 쓰기가 한 동기 구간이지만 이 엔진은 앞 프로세스를 잠금 밖에서 읽는다: 그 사이에 바뀐 것을 다시 봐야 한다
#[tokio::test]
async fn 앞_프로세스를_읽는_사이에_바뀐_것을_다시_본다() {
    for (what, part) in [("cli", "CLI가 떠 있습니다"), ("close", "열려 있지 않습니다"), ("reopen", "확인하지 못했습니다")] {
        let world = World::new(Foreground::Cli).await;
        let (core, clock, shared) = (world.core.clone(), world.clock.clone(), world.shared.clone());
        let handle = tokio::runtime::Handle::current();
        *world.shared.while_asking.lock().unwrap() = Some(Box::new(move || match what {
            "cli" => core.note_cli("s", true),
            "close" => core.close("s"),
            _ => {
                core.close("s");
                let target = Arc::new(TerminalTarget { sandbox_id: "sb".to_owned(), root: "/work".to_owned(), ..Default::default() });
                handle.block_on(core.open("s", target, SizeRequest::default(), Arc::new(Backend(shared.clone())), Some("다시".to_owned()))).unwrap();
                clock.fetch_add(PENDING, Ordering::SeqCst);
            }
        }));
        world.refused(&[ENTER], 409, part).await;
        assert!(world.written().is_empty(), "{what}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn 한꺼번에_답해도_하나만_보낸다() {
    let world = Arc::new(World::new(Foreground::Cli).await);
    let tasks: Vec<_> = (0..16).map(|_| world.clone()).map(|world| tokio::spawn(async move { world.send(&[ENTER]).await.is_ok() })).collect();
    let mut sent = 0;
    for task in tasks {
        sent += usize::from(task.await.unwrap());
    }
    assert_eq!((sent, world.written().len()), (1, 1));
}
