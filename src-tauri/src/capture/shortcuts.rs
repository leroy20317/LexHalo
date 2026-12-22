//! Pure shortcut bind-decision logic. Tauri registration stays in `host`.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoundShortcutSpecs {
    pub summon: String,
    pub translate: String,
    pub ocr: String,
    pub selection: String,
    pub clipboard_translate: String,
    pub file_ocr: String,
    pub clipboard_ocr: String,
    pub silent_screenshot_ocr: String,
    pub show_ocr_window: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ShortcutRegistration {
    pub summon: bool,
    pub translate: bool,
    pub ocr: bool,
    pub selection: bool,
    pub clipboard_translate: bool,
    pub file_ocr: bool,
    pub clipboard_ocr: bool,
    pub silent_screenshot_ocr: bool,
    pub show_ocr_window: bool,
    pub errors: Vec<String>,
    pub summon_spec: String,
    pub translate_spec: String,
    pub ocr_spec: String,
    pub selection_spec: String,
    pub clipboard_translate_spec: String,
    pub file_ocr_spec: String,
    pub clipboard_ocr_spec: String,
    pub silent_screenshot_ocr_spec: String,
    pub show_ocr_window_spec: String,
}

pub type ShortcutParse = Result<String, String>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShortcutAction {
    Summon,
    Translate,
    Ocr,
    Selection,
    ClipboardTranslate,
    FileOcr,
    ClipboardOcr,
    SilentScreenshotOcr,
    ShowOcrWindow,
}

#[derive(Clone, Debug)]
pub struct ParsedShortcutSpecs {
    pub summon: ShortcutParse,
    pub translate: ShortcutParse,
    pub ocr: ShortcutParse,
    pub selection: ShortcutParse,
    pub clipboard_translate: ShortcutParse,
    pub file_ocr: ShortcutParse,
    pub clipboard_ocr: ShortcutParse,
    pub silent_screenshot_ocr: ShortcutParse,
    pub show_ocr_window: ShortcutParse,
}

impl BoundShortcutSpecs {
    pub fn entries(&self) -> [(ShortcutAction, &str); 9] {
        [
            (ShortcutAction::Summon, self.summon.as_str()),
            (ShortcutAction::Translate, self.translate.as_str()),
            (ShortcutAction::Ocr, self.ocr.as_str()),
            (ShortcutAction::Selection, self.selection.as_str()),
            (
                ShortcutAction::ClipboardTranslate,
                self.clipboard_translate.as_str(),
            ),
            (ShortcutAction::FileOcr, self.file_ocr.as_str()),
            (ShortcutAction::ClipboardOcr, self.clipboard_ocr.as_str()),
            (
                ShortcutAction::SilentScreenshotOcr,
                self.silent_screenshot_ocr.as_str(),
            ),
            (ShortcutAction::ShowOcrWindow, self.show_ocr_window.as_str()),
        ]
    }
}

impl Default for ParsedShortcutSpecs {
    fn default() -> Self {
        Self {
            summon: Ok(String::new()),
            translate: Ok(String::new()),
            ocr: Ok(String::new()),
            selection: Ok(String::new()),
            clipboard_translate: Ok(String::new()),
            file_ocr: Ok(String::new()),
            clipboard_ocr: Ok(String::new()),
            silent_screenshot_ocr: Ok(String::new()),
            show_ocr_window: Ok(String::new()),
        }
    }
}

impl ShortcutAction {
    pub fn tray_action(self) -> Option<&'static str> {
        match self {
            Self::ClipboardTranslate => Some("clipboard-translate"),
            Self::FileOcr => Some("file-ocr"),
            Self::ClipboardOcr => Some("clipboard-ocr"),
            Self::SilentScreenshotOcr => Some("silent-screenshot-ocr"),
            Self::ShowOcrWindow => Some("show-ocr-window"),
            _ => None,
        }
    }
}

/// Decide which specs to keep after `unregister_all`.
///
/// Invalid parse for one action keeps that action's old spec and records an
/// error, without aborting the others. A failed new registration retries the
/// old spec. `register_ok` is called with the action and candidate accelerator
/// (never empty). `Ok(())` means that binding registered. `Err` is a short
/// reason shown to the user, and the previous spec is kept when it still
/// registers.
pub fn resolve_shortcut_specs(
    old: &BoundShortcutSpecs,
    parsed: &ParsedShortcutSpecs,
    mut register_ok: impl FnMut(ShortcutAction, &str) -> Result<(), String>,
) -> (BoundShortcutSpecs, ShortcutRegistration) {
    let parsed = block_duplicate_newcomers(old, parsed);
    let mut status = ShortcutRegistration::default();
    let (summon, summon_ok, summon_err) = resolve_one(
        action_label(ShortcutAction::Summon),
        ShortcutAction::Summon,
        &old.summon,
        &parsed.summon,
        &mut register_ok,
    );
    let (translate, translate_ok, translate_err) = resolve_one(
        action_label(ShortcutAction::Translate),
        ShortcutAction::Translate,
        &old.translate,
        &parsed.translate,
        &mut register_ok,
    );
    let (ocr, ocr_ok, ocr_err) = resolve_one(
        action_label(ShortcutAction::Ocr),
        ShortcutAction::Ocr,
        &old.ocr,
        &parsed.ocr,
        &mut register_ok,
    );
    let (selection, selection_ok, selection_err) = resolve_one(
        action_label(ShortcutAction::Selection),
        ShortcutAction::Selection,
        &old.selection,
        &parsed.selection,
        &mut register_ok,
    );
    let (clipboard_translate, clipboard_translate_ok, clipboard_translate_err) = resolve_one(
        action_label(ShortcutAction::ClipboardTranslate),
        ShortcutAction::ClipboardTranslate,
        &old.clipboard_translate,
        &parsed.clipboard_translate,
        &mut register_ok,
    );
    let (file_ocr, file_ocr_ok, file_ocr_err) = resolve_one(
        action_label(ShortcutAction::FileOcr),
        ShortcutAction::FileOcr,
        &old.file_ocr,
        &parsed.file_ocr,
        &mut register_ok,
    );
    let (clipboard_ocr, clipboard_ocr_ok, clipboard_ocr_err) = resolve_one(
        action_label(ShortcutAction::ClipboardOcr),
        ShortcutAction::ClipboardOcr,
        &old.clipboard_ocr,
        &parsed.clipboard_ocr,
        &mut register_ok,
    );
    let (silent_screenshot_ocr, silent_screenshot_ocr_ok, silent_screenshot_ocr_err) = resolve_one(
        action_label(ShortcutAction::SilentScreenshotOcr),
        ShortcutAction::SilentScreenshotOcr,
        &old.silent_screenshot_ocr,
        &parsed.silent_screenshot_ocr,
        &mut register_ok,
    );
    let (show_ocr_window, show_ocr_window_ok, show_ocr_window_err) = resolve_one(
        action_label(ShortcutAction::ShowOcrWindow),
        ShortcutAction::ShowOcrWindow,
        &old.show_ocr_window,
        &parsed.show_ocr_window,
        &mut register_ok,
    );

    status.summon = summon_ok;
    status.translate = translate_ok;
    status.ocr = ocr_ok;
    status.selection = selection_ok;
    status.clipboard_translate = clipboard_translate_ok;
    status.file_ocr = file_ocr_ok;
    status.clipboard_ocr = clipboard_ocr_ok;
    status.silent_screenshot_ocr = silent_screenshot_ocr_ok;
    status.show_ocr_window = show_ocr_window_ok;

    status.summon_spec = summon.clone();
    status.translate_spec = translate.clone();
    status.ocr_spec = ocr.clone();
    status.selection_spec = selection.clone();
    status.clipboard_translate_spec = clipboard_translate.clone();
    status.file_ocr_spec = file_ocr.clone();
    status.clipboard_ocr_spec = clipboard_ocr.clone();
    status.silent_screenshot_ocr_spec = silent_screenshot_ocr.clone();
    status.show_ocr_window_spec = show_ocr_window.clone();

    for error in [
        summon_err,
        translate_err,
        ocr_err,
        selection_err,
        clipboard_translate_err,
        file_ocr_err,
        clipboard_ocr_err,
        silent_screenshot_ocr_err,
        show_ocr_window_err,
    ]
    .into_iter()
    .flatten()
    {
        status.errors.push(error);
    }

    (
        BoundShortcutSpecs {
            summon,
            translate,
            ocr,
            selection,
            clipboard_translate,
            file_ocr,
            clipboard_ocr,
            silent_screenshot_ocr,
            show_ocr_window,
        },
        status,
    )
}

fn action_label(action: ShortcutAction) -> &'static str {
    match action {
        ShortcutAction::Summon => "显示 / 隐藏浮窗",
        ShortcutAction::Translate => "截图翻译",
        ShortcutAction::Ocr => "截图识字",
        ShortcutAction::Selection => "划词翻译",
        ShortcutAction::ClipboardTranslate => "剪贴板翻译",
        ShortcutAction::FileOcr => "选择图片 OCR",
        ShortcutAction::ClipboardOcr => "剪贴板图片 OCR",
        ShortcutAction::SilentScreenshotOcr => "静默截图 OCR",
        ShortcutAction::ShowOcrWindow => "显示 OCR 窗口",
    }
}

/// Same physical combo, ignoring modifier order and `Key`/`Digit` prefixes.
pub fn shortcut_identity(spec: &str) -> String {
    let mut mods = Vec::new();
    let mut code = String::new();
    for part in spec
        .split('+')
        .map(str::trim)
        .filter(|part| !part.is_empty())
    {
        match part {
            "Alt" | "Option" => mods.push("alt"),
            "Control" | "Ctrl" => mods.push("control"),
            "Shift" => mods.push("shift"),
            "Meta" | "Super" | "Cmd" | "Command" => mods.push("super"),
            other => code = normalize_shortcut_code(other),
        }
    }
    if code.is_empty() {
        return String::new();
    }
    mods.sort_unstable();
    mods.dedup();
    mods.push(code.as_str());
    mods.join("+")
}

/// Carbon virtual key and modifier flags for an accelerator, when we know both.
pub fn carbon_hotkey(spec: &str) -> Option<(u32, u32)> {
    let mut mods = 0u32;
    let mut code = None;
    for part in spec
        .split('+')
        .map(str::trim)
        .filter(|part| !part.is_empty())
    {
        match part {
            "Alt" | "Option" => mods |= 2048,
            "Control" | "Ctrl" => mods |= 4096,
            "Shift" => mods |= 512,
            "Meta" | "Super" | "Cmd" | "Command" => mods |= 256,
            other => code = Some(carbon_key_code(other)?),
        }
    }
    Some((code?, mods))
}

fn carbon_key_code(token: &str) -> Option<u32> {
    Some(match token {
        "KeyA" | "A" => 0x00,
        "KeyS" | "S" => 0x01,
        "KeyD" | "D" => 0x02,
        "KeyF" | "F" => 0x03,
        "KeyH" | "H" => 0x04,
        "KeyG" | "G" => 0x05,
        "KeyZ" | "Z" => 0x06,
        "KeyX" | "X" => 0x07,
        "KeyC" | "C" => 0x08,
        "KeyV" | "V" => 0x09,
        "KeyB" | "B" => 0x0b,
        "KeyQ" | "Q" => 0x0c,
        "KeyW" | "W" => 0x0d,
        "KeyE" | "E" => 0x0e,
        "KeyR" | "R" => 0x0f,
        "KeyY" | "Y" => 0x10,
        "KeyT" | "T" => 0x11,
        "Digit1" | "1" => 0x12,
        "Digit2" | "2" => 0x13,
        "Digit3" | "3" => 0x14,
        "Digit4" | "4" => 0x15,
        "Digit6" | "6" => 0x16,
        "Digit5" | "5" => 0x17,
        "Digit9" | "9" => 0x19,
        "Digit7" | "7" => 0x1a,
        "Digit8" | "8" => 0x1c,
        "Digit0" | "0" => 0x1d,
        "KeyO" | "O" => 0x1f,
        "KeyU" | "U" => 0x20,
        "KeyI" | "I" => 0x22,
        "KeyP" | "P" => 0x23,
        "KeyL" | "L" => 0x25,
        "KeyJ" | "J" => 0x26,
        "KeyK" | "K" => 0x28,
        "KeyN" | "N" => 0x2d,
        "KeyM" | "M" => 0x2e,
        "Space" => 0x31,
        _ => return None,
    })
}

/// Enabled system shortcuts are `(virtual key, carbon modifiers)`.
pub fn symbolic_hotkey_blocks(spec: &str, enabled: &[(u32, u32)]) -> bool {
    let Some((code, mods)) = carbon_hotkey(spec) else {
        return false;
    };
    enabled
        .iter()
        .any(|(key, flags)| *key == code && *flags == mods)
}

fn normalize_shortcut_code(token: &str) -> String {
    let token = token.trim();
    if let Some(letter) = token.strip_prefix("Key") {
        if letter.len() == 1 {
            return letter.to_ascii_lowercase();
        }
    }
    if let Some(digit) = token.strip_prefix("Digit") {
        if digit.len() == 1 && digit.chars().all(|ch| ch.is_ascii_digit()) {
            return digit.to_string();
        }
    }
    token.to_ascii_lowercase()
}

/// A new combo that matches a shortcut another action still owns is rejected.
/// The owner keeps the combo. The newcomer keeps its previous combo.
fn block_duplicate_newcomers(
    old: &BoundShortcutSpecs,
    parsed: &ParsedShortcutSpecs,
) -> ParsedShortcutSpecs {
    let rows = [
        (ShortcutAction::Summon, old.summon.as_str(), &parsed.summon),
        (
            ShortcutAction::Translate,
            old.translate.as_str(),
            &parsed.translate,
        ),
        (ShortcutAction::Ocr, old.ocr.as_str(), &parsed.ocr),
        (
            ShortcutAction::Selection,
            old.selection.as_str(),
            &parsed.selection,
        ),
        (
            ShortcutAction::ClipboardTranslate,
            old.clipboard_translate.as_str(),
            &parsed.clipboard_translate,
        ),
        (
            ShortcutAction::FileOcr,
            old.file_ocr.as_str(),
            &parsed.file_ocr,
        ),
        (
            ShortcutAction::ClipboardOcr,
            old.clipboard_ocr.as_str(),
            &parsed.clipboard_ocr,
        ),
        (
            ShortcutAction::SilentScreenshotOcr,
            old.silent_screenshot_ocr.as_str(),
            &parsed.silent_screenshot_ocr,
        ),
        (
            ShortcutAction::ShowOcrWindow,
            old.show_ocr_window.as_str(),
            &parsed.show_ocr_window,
        ),
    ];
    let mut blocked: [Option<String>; 9] = Default::default();
    for (index, (_action, old_spec, parsed_spec)) in rows.iter().enumerate() {
        let Ok(candidate) = parsed_spec else {
            continue;
        };
        let identity = shortcut_identity(candidate);
        if identity.is_empty() {
            continue;
        }
        if identity == "super+," || identity == "control+," {
            blocked[index] = Some("该快捷键已用于偏好设置".into());
            continue;
        }
        if shortcut_identity(old_spec) == identity {
            continue;
        }
        let owner = rows.iter().enumerate().find(|(other, (_, other_old, _))| {
            *other != index && shortcut_identity(other_old) == identity
        });
        if let Some((_, (owner_action, _, _))) = owner {
            blocked[index] = Some(format!("该快捷键已用于{}", action_label(*owner_action)));
            continue;
        }
        let previous_newcomer =
            rows[..index]
                .iter()
                .enumerate()
                .find(|(_, (_, _, other_parsed))| {
                    if let Ok(other_cand) = other_parsed {
                        shortcut_identity(other_cand) == identity
                    } else {
                        false
                    }
                });
        if let Some((_, (other_action, _, _))) = previous_newcomer {
            blocked[index] = Some(format!("该快捷键已用于{}", action_label(*other_action)));
        }
    }
    ParsedShortcutSpecs {
        summon: blocked[0]
            .clone()
            .map(Err)
            .unwrap_or_else(|| parsed.summon.clone()),
        translate: blocked[1]
            .clone()
            .map(Err)
            .unwrap_or_else(|| parsed.translate.clone()),
        ocr: blocked[2]
            .clone()
            .map(Err)
            .unwrap_or_else(|| parsed.ocr.clone()),
        selection: blocked[3]
            .clone()
            .map(Err)
            .unwrap_or_else(|| parsed.selection.clone()),
        clipboard_translate: blocked[4]
            .clone()
            .map(Err)
            .unwrap_or_else(|| parsed.clipboard_translate.clone()),
        file_ocr: blocked[5]
            .clone()
            .map(Err)
            .unwrap_or_else(|| parsed.file_ocr.clone()),
        clipboard_ocr: blocked[6]
            .clone()
            .map(Err)
            .unwrap_or_else(|| parsed.clipboard_ocr.clone()),
        silent_screenshot_ocr: blocked[7]
            .clone()
            .map(Err)
            .unwrap_or_else(|| parsed.silent_screenshot_ocr.clone()),
        show_ocr_window: blocked[8]
            .clone()
            .map(Err)
            .unwrap_or_else(|| parsed.show_ocr_window.clone()),
    }
}

fn resolve_one(
    label: &str,
    action: ShortcutAction,
    old: &str,
    parsed: &ShortcutParse,
    register_ok: &mut impl FnMut(ShortcutAction, &str) -> Result<(), String>,
) -> (String, bool, Option<String>) {
    let (candidate, parse_error) = match parsed {
        Ok(spec) => (spec.clone(), None),
        Err(error) => (old.to_string(), Some(format!("{label}未能更换：{error}"))),
    };
    if candidate.trim().is_empty() {
        return (String::new(), false, parse_error);
    }
    match register_ok(action, &candidate) {
        Ok(()) => return (candidate, true, parse_error),
        Err(reason) => {
            let register_error = format!("{label}未能更换：{reason}");
            if !old.trim().is_empty() && candidate != old {
                if register_ok(action, old).is_ok() {
                    return (
                        old.to_string(),
                        true,
                        Some(parse_error.unwrap_or(register_error)),
                    );
                }
            }
            if !old.trim().is_empty() && candidate == old {
                return (
                    old.to_string(),
                    false,
                    Some(parse_error.unwrap_or(register_error)),
                );
            }
            if !old.trim().is_empty() {
                return (
                    old.to_string(),
                    false,
                    Some(parse_error.unwrap_or(register_error)),
                );
            }
            (
                String::new(),
                false,
                Some(parse_error.unwrap_or(register_error)),
            )
        }
    }
}

pub fn default_shortcut_specs() -> BoundShortcutSpecs {
    BoundShortcutSpecs {
        summon: "Alt+Space".into(),
        translate: "Alt+KeyS".into(),
        ocr: "Alt+KeyO".into(),
        selection: "Alt+KeyD".into(),
        clipboard_translate: "Alt+KeyV".into(),
        silent_screenshot_ocr: "Alt+Shift+KeyO".into(),
        file_ocr: "Alt+Shift+KeyF".into(),
        clipboard_ocr: "Alt+Shift+KeyV".into(),
        show_ocr_window: "Alt+Shift+Space".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn specs(summon: &str, translate: &str, ocr: &str, selection: &str) -> BoundShortcutSpecs {
        BoundShortcutSpecs {
            summon: summon.into(),
            translate: translate.into(),
            ocr: ocr.into(),
            selection: selection.into(),
            ..Default::default()
        }
    }

    fn all_ok(summon: &str, translate: &str, ocr: &str, selection: &str) -> ParsedShortcutSpecs {
        ParsedShortcutSpecs {
            summon: Ok(summon.into()),
            translate: Ok(translate.into()),
            ocr: Ok(ocr.into()),
            selection: Ok(selection.into()),
            ..Default::default()
        }
    }

    #[test]
    fn single_conflict_keeps_old() {
        let old = specs("Alt+Space", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let parsed = all_ok("Alt+KeyX", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let (bound, status) = resolve_shortcut_specs(&old, &parsed, |_, spec| {
            if spec == "Alt+KeyX" {
                Err("该快捷键已被占用".into())
            } else {
                Ok(())
            }
        });
        assert_eq!(bound.summon, "Alt+Space");
        assert_eq!(bound.translate, "Alt+KeyS");
        assert!(status.summon);
        assert_eq!(status.summon_spec, "Alt+Space");
        assert!(status
            .errors
            .iter()
            .any(|error| error.contains("显示 / 隐藏浮窗")));
    }

    #[test]
    fn partial_failure_restores_old_for_failed_action() {
        let old = specs("Alt+Space", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let parsed = all_ok("Alt+KeyQ", "Alt+KeyW", "Alt+KeyO", "Alt+KeyD");
        let (bound, status) = resolve_shortcut_specs(&old, &parsed, |_, spec| {
            if spec == "Alt+KeyW" {
                Err("该快捷键已被占用".into())
            } else {
                Ok(())
            }
        });
        assert_eq!(bound.summon, "Alt+KeyQ");
        assert_eq!(bound.translate, "Alt+KeyS");
        assert_eq!(bound.ocr, "Alt+KeyO");
        assert!(status.summon);
        assert!(status.translate);
        assert_eq!(status.translate_spec, "Alt+KeyS");
        assert!(status.errors.iter().any(|error| error.contains("截图翻译")));
    }

    #[test]
    fn unregister_all_then_restore() {
        let old = specs("Alt+Space", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let parsed = all_ok("Conflict+X", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let mut calls = Vec::new();
        let (bound, status) = resolve_shortcut_specs(&old, &parsed, |_, spec| {
            calls.push(spec.to_string());
            if spec == "Conflict+X" {
                Err("该快捷键已被占用".into())
            } else {
                Ok(())
            }
        });
        assert_eq!(bound.summon, "Alt+Space");
        assert!(status.summon);
        assert_eq!(calls.first().map(String::as_str), Some("Conflict+X"));
        assert!(calls.iter().any(|spec| spec == "Alt+Space"));
    }

    #[test]
    fn invalid_parse_keeps_old_and_continues() {
        let old = specs("Alt+Space", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let parsed = ParsedShortcutSpecs {
            summon: Err("不支持的按键：Foo".into()),
            translate: Ok("Alt+KeyT".into()),
            ocr: Ok("Alt+KeyO".into()),
            selection: Ok("Alt+KeyD".into()),
            ..Default::default()
        };
        let (bound, status) = resolve_shortcut_specs(&old, &parsed, |_, _| Ok(()));
        assert_eq!(bound.summon, "Alt+Space");
        assert_eq!(bound.translate, "Alt+KeyT");
        assert!(status.summon);
        assert!(status.translate);
        assert!(status.errors.iter().any(|error| error.contains("Foo")));
    }

    #[test]
    fn both_fail_keeps_old_spec() {
        let old = specs("Alt+Space", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let parsed = all_ok("Bad+New", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let (bound, status) =
            resolve_shortcut_specs(&old, &parsed, |_, _| Err("该快捷键已被占用".into()));
        assert_eq!(bound.summon, "Alt+Space");
        assert!(!status.summon);
        assert_eq!(status.summon_spec, "Alt+Space");
        assert!(!status.errors.is_empty());
    }

    #[test]
    fn same_key_rebind_failure_keeps_old() {
        let old = specs("Alt+Space", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let parsed = all_ok("Alt+Space", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let (bound, status) = resolve_shortcut_specs(&old, &parsed, |_, spec| {
            if spec == "Alt+Space" {
                Err("该快捷键已被占用".into())
            } else {
                Ok(())
            }
        });
        assert_eq!(bound.summon, "Alt+Space");
        assert!(!status.summon);
        assert_eq!(status.summon_spec, "Alt+Space");
        assert!(status
            .errors
            .iter()
            .any(|error| error.contains("显示 / 隐藏浮窗")));
    }

    #[test]
    fn explicit_unbound_stays_empty_instead_of_restoring_old() {
        let old = specs("Alt+Space", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let parsed = all_ok("", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let (bound, status) = resolve_shortcut_specs(&old, &parsed, |_, spec| {
            assert!(!spec.is_empty());
            Ok(())
        });
        assert_eq!(bound.summon, "");
        assert!(!status.summon);
        assert_eq!(status.summon_spec, "");
        assert_eq!(bound.translate, "Alt+KeyS");
        assert!(status.errors.is_empty());
    }

    #[test]
    fn duplicate_newcomer_keeps_owner_and_previous_combo() {
        let old = specs("Alt+Space", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let parsed = all_ok("Alt+KeyD", "Alt+KeyS", "Alt+KeyO", "Alt+KeyD");
        let mut calls = Vec::new();
        let (bound, status) = resolve_shortcut_specs(&old, &parsed, |_, spec| {
            calls.push(spec.to_string());
            Ok(())
        });
        assert_eq!(bound.summon, "Alt+Space");
        assert_eq!(bound.selection, "Alt+KeyD");
        assert!(status.summon);
        assert!(status.selection);
        assert!(status.errors.iter().any(|error| error.contains("划词翻译")));
        assert_eq!(
            calls
                .iter()
                .filter(|spec| spec.as_str() == "Alt+KeyD")
                .count(),
            1
        );
        assert!(calls.iter().any(|spec| spec == "Alt+Space"));
    }

    #[test]
    fn shortcut_identity_ignores_modifier_order_and_key_prefix() {
        assert_eq!(shortcut_identity("Alt+KeyD"), shortcut_identity("Option+D"));
        assert_eq!(
            shortcut_identity("Shift+Alt+KeyP"),
            shortcut_identity("Alt+Shift+P")
        );
        assert_eq!(shortcut_identity(""), "");
    }

    #[test]
    fn system_shortcut_match_uses_carbon_key_and_modifiers() {
        let spotlight = [(0x31u32, 256u32)];
        assert!(symbolic_hotkey_blocks("Meta+Space", &spotlight));
        assert!(symbolic_hotkey_blocks("Command+Space", &spotlight));
        assert!(!symbolic_hotkey_blocks("Alt+Space", &spotlight));
        assert!(!symbolic_hotkey_blocks("Alt+KeyD", &spotlight));
    }
    fn parsed_current(bound: &BoundShortcutSpecs) -> ParsedShortcutSpecs {
        ParsedShortcutSpecs {
            summon: Ok(bound.summon.clone()),
            translate: Ok(bound.translate.clone()),
            ocr: Ok(bound.ocr.clone()),
            selection: Ok(bound.selection.clone()),
            clipboard_translate: Ok(bound.clipboard_translate.clone()),
            file_ocr: Ok(bound.file_ocr.clone()),
            clipboard_ocr: Ok(bound.clipboard_ocr.clone()),
            silent_screenshot_ocr: Ok(bound.silent_screenshot_ocr.clone()),
            show_ocr_window: Ok(bound.show_ocr_window.clone()),
        }
    }

    #[test]
    fn all_nine_bindings_are_available_for_recording_restore() {
        let mut configured = default_shortcut_specs();
        configured.clipboard_translate = "Control+Alt+KeyT".into();
        configured.file_ocr = "Control+Alt+KeyF".into();
        configured.clipboard_ocr = "Control+Alt+KeyC".into();
        configured.silent_screenshot_ocr = "Control+Alt+KeyS".into();
        configured.show_ocr_window = "Control+Alt+KeyW".into();
        let mut calls = Vec::new();
        let (restored, status) =
            resolve_shortcut_specs(&configured, &parsed_current(&configured), |action, key| {
                calls.push((action, key.to_string()));
                Ok(())
            });
        assert_eq!(calls.len(), 9);
        assert_eq!(configured.entries().len(), 9);
        assert_eq!(configured, restored);
        assert!(status.errors.is_empty());
        assert!(
            status.clipboard_translate
                && status.file_ocr
                && status.clipboard_ocr
                && status.silent_screenshot_ocr
                && status.show_ocr_window
        );
    }

    #[test]
    fn new_actions_share_the_menu_consumer_contract() {
        assert_eq!(
            ShortcutAction::ClipboardTranslate.tray_action(),
            Some("clipboard-translate")
        );
        assert_eq!(ShortcutAction::FileOcr.tray_action(), Some("file-ocr"));
        assert_eq!(
            ShortcutAction::ClipboardOcr.tray_action(),
            Some("clipboard-ocr")
        );
        assert_eq!(
            ShortcutAction::SilentScreenshotOcr.tray_action(),
            Some("silent-screenshot-ocr")
        );
        assert_eq!(
            ShortcutAction::ShowOcrWindow.tray_action(),
            Some("show-ocr-window")
        );
        assert_eq!(ShortcutAction::Summon.tray_action(), None);
    }

    #[test]
    fn new_action_conflict_retains_the_owner_and_failed_binding() {
        let mut old = default_shortcut_specs();
        old.file_ocr = "Control+Alt+KeyF".into();
        let mut parsed = parsed_current(&old);
        parsed.file_ocr = Ok(old.selection.clone());
        let (bound, status) = resolve_shortcut_specs(&old, &parsed, |_, _| Ok(()));
        assert_eq!(bound.selection, old.selection);
        assert_eq!(bound.file_ocr, old.file_ocr);
        assert!(status.file_ocr);
        assert!(status.errors.iter().any(|error| error.contains("划词翻译")));
        parsed.file_ocr = Ok("Control+Alt+KeyY".into());
        let (bound, status) = resolve_shortcut_specs(&old, &parsed, |_, key| {
            if key == "Control+Alt+KeyY" {
                Err("已占用".into())
            } else {
                Ok(())
            }
        });
        assert_eq!(bound.file_ocr, old.file_ocr);
        assert!(status.file_ocr);
        assert_eq!(status.file_ocr_spec, old.file_ocr);
    }

    #[test]
    fn duplicate_new_bindings_and_explicit_clear_use_actual_bound_specs() {
        let old = default_shortcut_specs();
        let mut parsed = parsed_current(&old);
        parsed.clipboard_translate = Ok("Control+Alt+KeyY".into());
        parsed.file_ocr = Ok("Control+Alt+KeyY".into());
        let (bound, status) = resolve_shortcut_specs(&old, &parsed, |_, _| Ok(()));
        assert_eq!(bound.clipboard_translate, "Control+Alt+KeyY");
        assert_eq!(bound.file_ocr, old.file_ocr);
        assert!(status.file_ocr);
        assert_eq!(status.file_ocr_spec, old.file_ocr);
        assert_eq!(status.errors.len(), 1);
        let mut clear = parsed_current(&bound);
        clear.clipboard_translate = Ok(String::new());
        let (cleared, status) = resolve_shortcut_specs(&bound, &clear, |_, _| Ok(()));
        assert!(cleared.clipboard_translate.is_empty());
        assert!(status.clipboard_translate_spec.is_empty());
        assert!(!status.clipboard_translate);
    }

    #[test]
    fn default_shortcut_specs_are_all_non_empty_and_unique() {
        let defaults = default_shortcut_specs();
        let entries = defaults.entries();
        assert_eq!(entries.len(), 9);
        let mut identities = std::collections::HashSet::new();
        for (action, spec) in entries {
            assert!(!spec.trim().is_empty(), "action {action:?} spec is empty");
            let identity = shortcut_identity(spec);
            assert!(
                !identity.is_empty(),
                "action {action:?} has invalid identity"
            );
            assert!(
                identities.insert(identity.clone()),
                "duplicate shortcut identity {identity} for action {action:?}"
            );
        }
    }
}
