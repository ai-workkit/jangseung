//! macOS 입력 소스(한글·영문) 읽기와 바꾸기. desk가 앞글쇠 동안 영문으로 바꿨다가 되돌리는 설정(ADR-384)이 쓴다.
//! 언제 바꾸고 되돌릴지는 TS(`apps/cli/src/desk/input-source.ts`)가 정하고, 여기는 Carbon의 TIS 함수를 부르기만 한다.
//!
//! - TIS 함수는 메인 스레드에서만 부를 수 있다. 다른 스레드에서 부르면 macOS가 프로세스를 죽일 수 있어 먼저 보고 오류로 돌려준다.
//! - Carbon은 처음 부를 때 연다(dlopen). 링크하면 이 모듈을 싣는 스튜디오 서버까지 모두 Carbon을 함께 싣는다.

/// 지금 입력 소스의 id(예: `com.apple.inputmethod.Korean.2SetKorean`)
pub fn current() -> Result<String, String> {
    platform::current()
}

/// 영문을 칠 수 있는 입력 소스의 id. 지금 것이 그러면 지금 것, 아니면 마지막으로 쓴 것이다
pub fn ascii_capable() -> Result<String, String> {
    platform::ascii_capable()
}

/// 이 id의 입력 소스로 바꾼다. 켜 둔 입력 소스 가운데 없으면 오류다
pub fn select(id: &str) -> Result<(), String> {
    platform::select(id)
}

#[cfg(not(target_os = "macos"))]
mod platform {
    const ONLY_MACOS: &str = "입력 소스는 macOS에서만 바꿀 수 있습니다";

    pub fn current() -> Result<String, String> {
        Err(ONLY_MACOS.into())
    }

    pub fn ascii_capable() -> Result<String, String> {
        Err(ONLY_MACOS.into())
    }

    pub fn select(_id: &str) -> Result<(), String> {
        Err(ONLY_MACOS.into())
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::{c_char, c_void, CStr};
    use std::sync::OnceLock;

    type Ref = *const c_void;

    const CARBON: &CStr = c"/System/Library/Frameworks/Carbon.framework/Carbon";
    const UTF8: u32 = 0x0800_0100;
    /// 입력 소스 id를 담을 자리. Apple과 입력기가 쓰는 id는 백 자를 넘지 않는다. 넘으면 오류다
    const ID_MAX: usize = 1024;

    /// Carbon(과 그것이 기대는 CoreFoundation)에서 찾은 함수
    struct Api {
        copy_current: unsafe extern "C" fn() -> Ref,
        copy_ascii: unsafe extern "C" fn() -> Ref,
        property: unsafe extern "C" fn(Ref, Ref) -> Ref,
        list: unsafe extern "C" fn(Ref, u8) -> Ref,
        select: unsafe extern "C" fn(Ref) -> i32,
        release: unsafe extern "C" fn(Ref),
        string: unsafe extern "C" fn(Ref, *mut c_char, isize, u32) -> u8,
        count: unsafe extern "C" fn(Ref) -> isize,
        at: unsafe extern "C" fn(Ref, isize) -> Ref,
        run_loop: unsafe extern "C" fn(Ref, f64, u8) -> i32,
        id_key: usize,
        default_mode: usize,
    }

    /// 쥔 CF 객체 하나. 놓을 때 CFRelease를 부른다
    struct Owned<'a>(&'a Api, Ref);

    impl Drop for Owned<'_> {
        fn drop(&mut self) {
            // SAFETY: Copy·Create 규칙으로 받은, 비어 있지 않은 참조다
            unsafe { (self.0.release)(self.1) }
        }
    }

    fn load() -> Result<Api, String> {
        // SAFETY: 시스템 프레임워크를 연다. 닫지 않으므로 찾은 주소는 프로세스가 끝날 때까지 산다
        let handle = unsafe { libc::dlopen(CARBON.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL) };
        if handle.is_null() {
            return Err("macOS의 Carbon을 열지 못했습니다".into());
        }
        let symbol = |name: &CStr| -> Result<*mut c_void, String> {
            // SAFETY: 위에서 연 손잡이와 NUL로 끝나는 이름이다
            let found = unsafe { libc::dlsym(handle, name.as_ptr()) };
            if found.is_null() { Err(format!("macOS의 Carbon에 {}가 없습니다", name.to_string_lossy())) } else { Ok(found) }
        };
        // 이름이 가리키는 전역 변수에 든 CFString
        let constant = |name: &CStr| -> Result<usize, String> {
            // SAFETY: 두 상수 모두 CFStringRef 하나를 담은 전역 변수다
            let value = unsafe { *symbol(name)?.cast::<Ref>() };
            if value.is_null() { Err(format!("macOS의 {}가 비어 있습니다", name.to_string_lossy())) } else { Ok(value as usize) }
        };
        // SAFETY: 이름마다 Apple 헤더(TextInputSources.h, CoreFoundation)에 적힌 C 함수의 꼴과 같다
        unsafe {
            Ok(Api {
                copy_current: std::mem::transmute::<*mut c_void, unsafe extern "C" fn() -> Ref>(symbol(c"TISCopyCurrentKeyboardInputSource")?),
                copy_ascii: std::mem::transmute::<*mut c_void, unsafe extern "C" fn() -> Ref>(symbol(c"TISCopyCurrentASCIICapableKeyboardInputSource")?),
                property: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(Ref, Ref) -> Ref>(symbol(c"TISGetInputSourceProperty")?),
                list: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(Ref, u8) -> Ref>(symbol(c"TISCreateInputSourceList")?),
                select: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(Ref) -> i32>(symbol(c"TISSelectInputSource")?),
                release: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(Ref)>(symbol(c"CFRelease")?),
                string: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(Ref, *mut c_char, isize, u32) -> u8>(symbol(c"CFStringGetCString")?),
                count: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(Ref) -> isize>(symbol(c"CFArrayGetCount")?),
                at: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(Ref, isize) -> Ref>(symbol(c"CFArrayGetValueAtIndex")?),
                run_loop: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(Ref, f64, u8) -> i32>(symbol(c"CFRunLoopRunInMode")?),
                id_key: constant(c"kTISPropertyInputSourceID")?,
                default_mode: constant(c"kCFRunLoopDefaultMode")?,
            })
        }
    }

    fn api() -> Result<&'static Api, String> {
        // SAFETY: 인자 없는 조회다
        if unsafe { libc::pthread_main_np() } != 1 {
            return Err("입력 소스는 메인 스레드에서만 다룰 수 있습니다".into());
        }
        static API: OnceLock<Result<Api, String>> = OnceLock::new();
        API.get_or_init(load).as_ref().map_err(Clone::clone)
    }

    fn id_of(api: &Api, source: Ref) -> Result<String, String> {
        // SAFETY: 살아 있는 입력 소스와 키다. 돌아온 글은 입력 소스가 쥐고 있어 놓지 않는다
        let text = unsafe { (api.property)(source, api.id_key as Ref) };
        if text.is_null() {
            return Err("입력 소스의 id를 읽지 못했습니다".into());
        }
        let mut buffer = [0 as c_char; ID_MAX];
        // SAFETY: 버퍼의 크기를 함께 넘긴다. 성공하면 NUL로 끝난다
        if unsafe { (api.string)(text, buffer.as_mut_ptr(), ID_MAX as isize, UTF8) } == 0 {
            return Err("입력 소스의 id를 읽지 못했습니다".into());
        }
        // SAFETY: 위에서 NUL로 끝나는 글을 받았다
        Ok(unsafe { CStr::from_ptr(buffer.as_ptr()) }.to_string_lossy().into_owned())
    }

    pub fn current() -> Result<String, String> {
        let api = api()?;
        // desk는 메인 run loop를 돌리지 않는다. 그사이 사람이 바꿨다는 알림이 밀려 있으면 받아들이고 읽는다(기다리지 않는다)
        // SAFETY: 메인 스레드의 기본 모드를 0초 돌린다
        unsafe { (api.run_loop)(api.default_mode as Ref, 0.0, 0) };
        // SAFETY: 인자 없는 Copy 함수다
        let source = unsafe { (api.copy_current)() };
        if source.is_null() {
            return Err("지금 입력 소스를 읽지 못했습니다".into());
        }
        let source = Owned(api, source);
        id_of(api, source.1)
    }

    pub fn ascii_capable() -> Result<String, String> {
        let api = api()?;
        // SAFETY: 인자 없는 Copy 함수다
        let source = unsafe { (api.copy_ascii)() };
        if source.is_null() {
            return Err("영문 입력 소스를 찾지 못했습니다".into());
        }
        let source = Owned(api, source);
        id_of(api, source.1)
    }

    pub fn select(id: &str) -> Result<(), String> {
        let api = api()?;
        // SAFETY: 조건 없이 켜 둔 입력 소스만 받는다
        let list = unsafe { (api.list)(std::ptr::null(), 0) };
        if list.is_null() {
            return Err("입력 소스 목록을 읽지 못했습니다".into());
        }
        let list = Owned(api, list);
        // SAFETY: 받은 목록의 개수 안에서만 꺼낸다. 꺼낸 것은 목록이 쥐고 있다
        let found = unsafe { (0..(api.count)(list.1)).map(|at| (api.at)(list.1, at)).find(|source| id_of(api, *source).is_ok_and(|found| found == id)) };
        let Some(source) = found else {
            return Err(format!("켜 둔 입력 소스에 {id}가 없습니다"));
        };
        // SAFETY: 목록이 살아 있는 동안의 입력 소스다
        let status = unsafe { (api.select)(source) };
        if status == 0 { Ok(()) } else { Err(format!("입력 소스를 {id}로 바꾸지 못했습니다(OSStatus {status})")) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 시험은 사람이 쓰는 입력 소스를 바꾸지 않는다: 메인 스레드가 아니면 TIS에 닿기 전에 오류다. macOS가 아니면 늘 오류다
    #[test]
    fn refuses_outside_the_main_thread() {
        let results = std::thread::spawn(|| (current(), ascii_capable(), select("없는 입력 소스"))).join().expect("스레드");
        let expected = if cfg!(target_os = "macos") { "메인 스레드에서만" } else { "macOS에서만" };
        assert!(results.0.unwrap_err().contains(expected));
        assert!(results.1.unwrap_err().contains(expected));
        assert!(results.2.unwrap_err().contains(expected));
    }
}
