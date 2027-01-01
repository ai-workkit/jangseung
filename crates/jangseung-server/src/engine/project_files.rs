//! 제안으로 만들 파일(`generateFiles`·`specYaml`·`composeYaml`, `apps/studio/lib/server/project-detect.ts`)의 글을 Node와 글자까지 같게 만든다(#1300 ①). 쓰지는 않는다(쓰는 쪽은 `project_registry`).
use jangseung_guard::compose_import as compose;
use jangseung_guard::js::{json_quote, number_to_string};
use jangseung_guard::js_json::{object, stringify, JsValue};

use super::project_detect::{container_work_dir, list_of, object_of, posix_join, sanitize, text_of, Detection, Service, CONTAINER_WORKSPACE_ROOT, GENERATED_DOCKERFILE, GRADLE_USER_HOME, SPEC_FILE};

const GENERATED_COMPOSE: &str = "compose.b-studio.yaml";
const MOCKITO_AGENT_INIT_CONFIG_NAME: &str = "b_studio_mockito_agent_init";
const TEST_MEMORY_INIT_CONFIG_NAME: &str = "b_studio_test_memory_init";

/// `MOCKITO_AGENT_INIT_SCRIPT`(왜 필요한지는 Node 쪽 주석과 ADR-134)
const MOCKITO_AGENT_INIT_SCRIPT: &str = r#"// jangseung이 넣은 설정. 샌드박스 컨테이너는 colima 공유 폴더(sshfs) 안에서 도는데,
// 공유 폴더 안 파일은 소유자가 호스트 uid로 보여 HotSpot의 Attach Listener가 cwd의 .attach_pid<pid> 트리거 파일을
// 무시하고(소유자가 안 맞음) /tmp로 넘어가지도 않는다 — Mockito inline mock maker가 쓰는 JVM self-attach가
// 항상 실패한다. Mockito 공식 권장대로 mockito-core를 -javaagent로 붙여 attach 자체를 건너뛴다.
// 사용자 프로젝트 파일은 건드리지 않는다 — Gradle이 GRADLE_USER_HOME/init.d에서 자동으로 읽는 스크립트다.
allprojects {
  tasks.withType(Test).configureEach { t ->
    t.doFirst {
      if (t.allJvmArgs.any { it.startsWith('-javaagent:') && it.contains('mockito-core') }) return
      def jar = t.classpath.files.find { it.name ==~ /mockito-core-.*\.jar/ }
      if (jar != null) {
        t.jvmArgs(["-javaagent:${jar.absolutePath}"])
        logger.lifecycle("jangseung: added -javaagent:${jar.name} to ${t.path} (JVM self-attach is blocked in the sandbox's shared-folder mount)")
      }
    }
  }
}
"#;

/// `TEST_MEMORY_INIT_SCRIPT`(왜 필요한지는 Node 쪽 주석과 ADR-138)
const TEST_MEMORY_INIT_SCRIPT: &str = r#"// jangseung이 넣은 설정. 테스트 워커 JVM의 기본 힙·메타스페이스 크기는 JVM 에르고노믹스가
// "보이는 메모리"(이 컨테이너는 메모리 한도를 걸지 않아 colima VM 전체 메모리)를 기준으로 자동으로 잡는다.
// 같은 컨테이너에서 개발 서버(bootRun)가 이미 돌고 있으면 두 JVM의 메모리 합이 VM의 남은 메모리를 넘어
// 커널이 컨테이너를 통째로 종료시킨다. 사용자가 이미 정한 값은 덮어쓰지 않는다.
allprojects {
  tasks.withType(Test).configureEach { t ->
    if (!t.maxHeapSize) t.maxHeapSize = '512m'
    if (!t.jvmArgs.any { it.startsWith('-XX:MaxMetaspaceSize') }) t.jvmArgs(['-XX:MaxMetaspaceSize=256m'])
  }
}
"#;

/// 만들 파일 하나. `path`는 프로젝트 폴더 기준
#[derive(Debug, Clone, PartialEq)]
pub(super) struct GeneratedFile {
    pub path: String,
    pub content: String,
}

impl GeneratedFile {
    pub fn to_value(&self) -> JsValue {
        object(vec![("path", Some(JsValue::str(&self.path))), ("content", Some(JsValue::str(&self.content)))])
    }
}

/// 제안한 서비스로 만들 파일. 이미 studio.yaml이 있거나 서비스가 없으면 아무것도 만들지 않는다
pub(super) fn generate(detection: &Detection) -> Vec<GeneratedFile> {
    if detection.has_spec || detection.services.is_empty() {
        return Vec::new();
    }
    let mut files = vec![GeneratedFile { path: SPEC_FILE.to_owned(), content: spec_yaml(detection) }, GeneratedFile { path: GENERATED_COMPOSE.to_owned(), content: compose_yaml(&detection.services, &detection.infra) }];
    files.extend(detection.services.iter().map(|service| GeneratedFile { path: posix_join(&service.path, GENERATED_DOCKERFILE), content: service.dockerfile.clone() }));
    files
}

/// `yamlString(value)`: 안전한 글자뿐이면 그대로, 아니면 JSON 글자
fn yaml_string(value: &str) -> String {
    if !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-')) { value.to_owned() } else { json_quote(value) }
}

/// JS `Object.entries(value)`: 글자와 배열은 자리 번호가 키다. 사용자 compose의 `healthcheck`는 객체가 아닐 수 있다
fn js_entries(value: &JsValue) -> Vec<(String, JsValue)> {
    match value {
        JsValue::Obj(fields) => fields.entries_js_order().into_iter().map(|(key, value)| (key.to_owned(), value.clone())).collect(),
        JsValue::Arr(items) => items.iter().enumerate().map(|(at, item)| (at.to_string(), item.clone())).collect(),
        JsValue::Str(text) => text.chars().enumerate().map(|(at, c)| (at.to_string(), JsValue::str(c))).collect(),
        _ => Vec::new(),
    }
}

fn spec_yaml(detection: &Detection) -> String {
    let name = Some(sanitize(&detection.name)).filter(|name| !name.is_empty()).unwrap_or_else(|| "project".to_owned());
    let mut lines = vec![
        "# jangseung이 폴더를 보고 만든 설정. 이 파일과 compose.b-studio.yaml·Dockerfile.b-studio는 git 추적에서 빼 두었습니다.".to_owned(),
        "# 틀린 추측이 있으면 고쳐도 됩니다. 팀과 나누려면 .git/info/exclude에서 빼고 커밋하세요".to_owned(),
        "version: 1".to_owned(),
        format!("name: {name}"),
        format!("compose: {GENERATED_COMPOSE}"),
        String::new(),
        "services:".to_owned(),
    ];
    for service in &detection.services {
        lines.extend([
            format!("  {}:", service.name),
            "    source: managed".to_owned(),
            format!("    template: {}", service.template),
            format!("    path: {}", yaml_string(&service.path)),
            format!("    port: {}", number_to_string(service.port)),
            format!("    preview: {}", service.preview),
        ]);
        if let Some(ready) = &service.ready {
            let status = ready.expect_status.map(|status| format!("expectStatus: {status}, ")).unwrap_or_default();
            lines.push(format!("    ready: {{ path: {}, {status}timeoutSeconds: {} }}", ready.path, if service.template == "spring-boot" { 900 } else { 300 }));
        }
        if let Some(contract) = service.contract {
            lines.push(format!("    contract: {{ extract: {contract} }}"));
        }
        if !service.includes.is_empty() {
            lines.push(format!("    includes: [{}]", service.includes.iter().map(|path| yaml_string(path)).collect::<Vec<_>>().join(", ")));
        }
        lines.extend(service.notes.iter().map(|note| format!("    # 확인: {note}")));
    }
    databases_yaml(&detection.infra, &mut lines);
    workflow_yaml(detection, &mut lines);
    lines.push(String::new());
    lines.join("\n")
}

fn workflow_yaml(detection: &Detection, lines: &mut Vec<String>) {
    let tests: Vec<(&Service, _)> = detection.services.iter().filter(|service| !service.opted_out).filter_map(|service| Some((service, service.test_command.as_ref()?))).collect();
    if tests.is_empty() && detection.wiring.is_none() {
        return;
    }
    lines.extend([String::new(), "workflow:".to_owned()]);
    if !tests.is_empty() {
        lines.push("  # 서비스 폴더에서 찾은 테스트 명령입니다(위 서비스의 \"확인:\" 메모 참고). 게이트가 test 단계에서 돌립니다".to_owned());
        lines.push("  tests:".to_owned());
        for (service, test) in tests {
            let command = stringify(&JsValue::Arr(test.command.iter().map(JsValue::str).collect()));
            let attempts = test.max_attempts.map(|times| format!(", maxAttempts: {times}")).unwrap_or_default();
            lines.push(format!("    - {{ name: {0}-test, service: {0}, command: {command}{attempts} }}", service.name));
        }
    }
    if let Some(wiring) = &detection.wiring {
        lines.extend([
            "  # 프론트엔드가 백엔드 주소를 자동으로 연결해 받습니다(위 서비스의 \"확인:\" 메모 참고). 화면은 뜨는데 API 호출만 깨지는".to_owned(),
            "  # 경우를 검증 게이트가 잡도록 기본 화면 확인을 하나 만들었습니다".to_owned(),
            "  pageChecks:".to_owned(),
            format!("    - {{ service: {}, path: /, mode: browser, fallbackProbe: {{ service: {}, path: {} }} }}", wiring.frontend, wiring.backend, yaml_string(wiring.probe_path)),
        ]);
    }
}

fn databases_yaml(infra: &[JsValue], lines: &mut Vec<String>) {
    let entries: Vec<String> = infra
        .iter()
        .filter_map(|service| {
            let spec = compose::database_spec_for(text_of(service, "engine"), &object_of(service, "environment"))?;
            Some(format!("  {}: {{ engine: postgres, database: {}, user: {} }}", text_of(service, "name"), text_of(&spec, "database"), text_of(&spec, "user")))
        })
        .collect();
    if entries.is_empty() {
        return;
    }
    lines.extend([String::new(), "# 체크포인트마다 상태를 저장해, 파일을 되돌릴 때 스키마와 데이터도 같은 시점으로 되돌린다".to_owned(), "databases:".to_owned()]);
    lines.extend(entries);
}

fn environment_yaml(environment: &jangseung_guard::js_json::JsObject, lines: &mut Vec<String>) {
    if environment.entries().is_empty() {
        return;
    }
    lines.push("    environment:".to_owned());
    lines.extend(environment.entries_js_order().into_iter().map(|(key, value)| format!("      {key}: {}", yaml_string(&value.to_js_string()))));
}

fn compose_yaml(services: &[Service], infra: &[JsValue]) -> String {
    let mut lines = vec!["# jangseung이 만든 개발용 compose. 샌드박스가 이 파일로 서비스를 띄운다".to_owned(), "services:".to_owned()];
    let mut volumes: Vec<String> = Vec::new();
    for service in services {
        let context = if service.path == "." { ".".to_owned() } else { format!("./{}", service.path) };
        let work_dir = container_work_dir(&service.path);
        lines.extend([format!("  {}:", service.name), format!("    build: {{ context: {context}, dockerfile: {GENERATED_DOCKERFILE} }}"), format!("    working_dir: {work_dir}")]);
        if service.gradle_test_init {
            lines.push("    configs:".to_owned());
            for (config, file) in [(MOCKITO_AGENT_INIT_CONFIG_NAME, "b-studio-mockito-agent.gradle"), (TEST_MEMORY_INIT_CONFIG_NAME, "b-studio-test-memory.gradle")] {
                lines.extend([format!("      - source: {config}"), format!("        target: {GRADLE_USER_HOME}/init.d/{file}")]);
            }
        }
        environment_yaml(&service.environment, &mut lines);
        lines.extend(["    volumes:".to_owned(), format!("      - .:{CONTAINER_WORKSPACE_ROOT}")]);
        for (volume, target) in service.volumes.entries_js_order() {
            let name = format!("{}-{volume}", service.name);
            let target = target.to_js_string();
            lines.push(format!("      - {name}:{}", if target.starts_with('/') { target } else { posix_join(&work_dir, &target) }));
            volumes.push(name);
        }
        if !service.depends_on.is_empty() {
            lines.push("    depends_on:".to_owned());
            for dep in &service.depends_on {
                let healthy = infra.iter().find(|candidate| text_of(candidate, "name") == dep).and_then(|found| found.prop("healthcheck")).is_some_and(JsValue::truthy);
                lines.push(format!("      {dep}: {{ condition: {} }}", if healthy { "service_healthy" } else { "service_started" }));
            }
        }
    }
    if !infra.is_empty() {
        lines.extend([String::new(), "  # studio.yaml에 없는 부가 서비스: 샌드박스와 함께 뜨고 함께 사라진다 (기존 compose에서 가져오거나 새로 제안했습니다)".to_owned()]);
        for service in infra {
            let proposed = service.prop("proposed").is_some_and(JsValue::truthy);
            lines.push(format!("  {}:", text_of(service, "name")));
            lines.push(if proposed { format!("    # 확인: {}", text_of(service, "reason")) } else { format!("    # {}에서 가져왔습니다", text_of(service, "sourceFile")) });
            lines.extend(list_of(service, "notes").into_iter().map(|note| format!("    # 확인: {note}")));
            lines.push(format!("    image: {}", text_of(service, "image")));
            environment_yaml(&object_of(service, "environment"), &mut lines);
            if let Some(command) = service.prop("command") {
                lines.push(format!("    command: {}", stringify(command)));
            }
            if let Some(healthcheck) = service.prop("healthcheck").filter(|value| value.truthy()) {
                lines.push("    healthcheck:".to_owned());
                for (key, value) in js_entries(healthcheck) {
                    lines.push(format!("      {key}: {}", value.as_str().map_or_else(|| stringify(&value), yaml_string)));
                }
            }
            let named = object_of(service, "volumes");
            if !named.entries().is_empty() {
                lines.push("    volumes:".to_owned());
                for (name, target) in named.entries_js_order() {
                    lines.push(format!("      - {name}:{}", target.to_js_string()));
                    volumes.push(name.to_owned());
                }
            }
            let depends_on = list_of(service, "dependsOn");
            if !depends_on.is_empty() {
                lines.push("    depends_on:".to_owned());
                lines.extend(depends_on.into_iter().map(|dep| format!("      - {dep}")));
            }
        }
    }
    if !volumes.is_empty() {
        lines.extend([String::new(), "volumes:".to_owned()]);
        lines.extend(volumes.into_iter().map(|volume| format!("  {volume}:")));
    }
    if services.iter().any(|service| service.gradle_test_init) {
        lines.extend([String::new(), "configs:".to_owned()]);
        for (config, script) in [(MOCKITO_AGENT_INIT_CONFIG_NAME, MOCKITO_AGENT_INIT_SCRIPT), (TEST_MEMORY_INIT_CONFIG_NAME, TEST_MEMORY_INIT_SCRIPT)] {
            lines.extend([format!("  {config}:"), "    content: |".to_owned()]);
            // compose가 `${...}`를 환경 변수로 바꾸지 않게 `$`를 `$$`로 적는다
            lines.extend(script.split('\n').map(|line| if line.is_empty() { String::new() } else { format!("      {}", line.replace('$', "$$")) }));
        }
    }
    lines.push(String::new());
    lines.join("\n")
}
