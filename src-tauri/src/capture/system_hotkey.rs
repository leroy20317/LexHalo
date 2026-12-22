//! Enabled macOS system shortcuts used while recording.
//! Disabled system shortcuts are ignored. Third-party apps are not in this list.

use core_foundation::base::TCFType;
use core_foundation::string::CFString;

use super::shortcuts::symbolic_hotkey_blocks;

pub fn enabled_symbolic_hotkeys_block(spec: &str) -> bool {
    symbolic_hotkey_blocks(spec, &enabled_symbolic_hotkeys())
}

fn enabled_symbolic_hotkeys() -> Vec<(u32, u32)> {
    let Some(array) = copy_symbolic_hotkeys() else {
        return Vec::new();
    };
    let code_key = CFString::new("kHISymbolicHotKeyCode");
    let mods_key = CFString::new("kHISymbolicHotKeyModifiers");
    let enabled_key = CFString::new("kHISymbolicHotKeyEnabled");
    let mut enabled = Vec::new();
    unsafe {
        let count = CFArrayGetCount(array);
        for index in 0..count {
            let item = CFArrayGetValueAtIndex(array, index);
            if item.is_null() {
                continue;
            }
            let code = cf_number_u32(CFDictionaryGetValue(
                item,
                code_key.as_concrete_TypeRef().cast(),
            ));
            let mods = cf_number_u32(CFDictionaryGetValue(
                item,
                mods_key.as_concrete_TypeRef().cast(),
            ));
            let on = cf_bool(CFDictionaryGetValue(
                item,
                enabled_key.as_concrete_TypeRef().cast(),
            ));
            if let (Some(code), Some(mods), Some(true)) = (code, mods, on) {
                enabled.push((code, mods));
            }
        }
        CFRelease(array);
    }
    enabled
}

fn copy_symbolic_hotkeys() -> Option<*const std::ffi::c_void> {
    unsafe {
        let mut array: *const std::ffi::c_void = std::ptr::null();
        if CopySymbolicHotKeys(&mut array) != 0 || array.is_null() {
            return None;
        }
        Some(array)
    }
}

fn cf_number_u32(value: *const std::ffi::c_void) -> Option<u32> {
    if value.is_null() {
        return None;
    }
    unsafe {
        if CFGetTypeID(value) != CFNumberGetTypeID() {
            return None;
        }
        let mut number: i64 = 0;
        if CFNumberGetValue(value, K_CF_NUMBER_SINT64, &mut number as *mut i64 as *mut _) != 0 {
            return u32::try_from(number).ok();
        }
        let mut narrow: i32 = 0;
        if CFNumberGetValue(value, K_CF_NUMBER_SINT32, &mut narrow as *mut i32 as *mut _) != 0 {
            return u32::try_from(narrow).ok();
        }
        None
    }
}

fn cf_bool(value: *const std::ffi::c_void) -> Option<bool> {
    if value.is_null() {
        return None;
    }
    unsafe {
        let kind = CFGetTypeID(value);
        if kind == CFBooleanGetTypeID() {
            return Some(CFBooleanGetValue(value));
        }
        cf_number_u32(value).map(|number| number != 0)
    }
}

const K_CF_NUMBER_SINT32: i32 = 3;
const K_CF_NUMBER_SINT64: i32 = 4;

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn CopySymbolicHotKeys(out: *mut *const std::ffi::c_void) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFArrayGetCount(array: *const std::ffi::c_void) -> isize;
    fn CFArrayGetValueAtIndex(
        array: *const std::ffi::c_void,
        index: isize,
    ) -> *const std::ffi::c_void;
    fn CFDictionaryGetValue(
        dict: *const std::ffi::c_void,
        key: *const std::ffi::c_void,
    ) -> *const std::ffi::c_void;
    fn CFGetTypeID(value: *const std::ffi::c_void) -> usize;
    fn CFNumberGetTypeID() -> usize;
    fn CFBooleanGetTypeID() -> usize;
    fn CFBooleanGetValue(value: *const std::ffi::c_void) -> bool;
    fn CFNumberGetValue(
        number: *const std::ffi::c_void,
        number_type: i32,
        value: *mut std::ffi::c_void,
    ) -> u8;
    fn CFRelease(value: *const std::ffi::c_void);
}
