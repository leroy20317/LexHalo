//! macOS 主线程上的菜单图像、结构匹配与捕获生命周期检查。

#[cfg(target_os = "macos")]
#[path = "../src/status_bar/macos.rs"]
mod macos;

#[cfg(target_os = "macos")]
fn main() {
    use macos::layout::{IMAGE_ITEM_INDICES, STATUS_MENU_ITEMS};
    use objc2::rc::Retained;
    use objc2::{msg_send, sel};
    use objc2_app_kit::{NSEventModifierFlags, NSImage, NSMenu, NSMenuItem};
    use objc2_foundation::{MainThreadMarker, NSData, NSObjectProtocol, NSSize, NSString};

    let marker = MainThreadMarker::new().expect("原生菜单检查必须在进程主线程执行");

    fn make_menu(marker: MainThreadMarker) -> Retained<NSMenu> {
        let menu = NSMenu::new(marker);
        let images: [&[u8]; 10] = [
            include_bytes!("../icons/menu-input.png"),
            include_bytes!("../icons/menu-selection.png"),
            include_bytes!("../icons/menu-screenshot.png"),
            include_bytes!("../icons/menu-clipboard-translate.png"),
            include_bytes!("../icons/menu-ocr.png"),
            include_bytes!("../icons/menu-silent-ocr.png"),
            include_bytes!("../icons/menu-file-ocr.png"),
            include_bytes!("../icons/menu-clipboard-ocr.png"),
            include_bytes!("../icons/menu-ocr-window.png"),
            include_bytes!("../icons/menu-settings.png"),
        ];
        for (index, def) in STATUS_MENU_ITEMS.iter().enumerate() {
            if def.is_separator {
                menu.addItem(&NSMenuItem::separatorItem(marker));
                continue;
            }
            let item = NSMenuItem::new(marker);
            item.setTitle(&NSString::from_str(def.title));
            if let Some(pos) = IMAGE_ITEM_INDICES.iter().position(|&i| i == index as isize) {
                let data = NSData::with_bytes(images[pos]);
                let image =
                    NSImage::initWithData(marker.alloc(), &data).expect("菜单图片必须可解码");
                image.setSize(NSSize::new(18.0, 18.0));
                item.setImage(Some(&image));
            }
            if index == 0 {
                item.setKeyEquivalent(&NSString::from_str(" "));
            } else if index == 11 {
                item.setKeyEquivalent(&NSString::from_str(","));
            }
            menu.addItem(&item);
        }
        menu
    }

    assert!(macos::capture_status_menu().is_some());
    assert_eq!(
        macos::apply_status_menu_patch(None).unwrap_err(),
        "状态栏菜单未在主线程构造"
    );

    for round in 0..2 {
        let guard = macos::capture_status_menu().expect("必须能注册主线程观察者");
        let unrelated = make_menu(marker);
        unrelated
            .itemAtIndex(2)
            .unwrap()
            .setTitle(&NSString::from_str("其他截图操作"));
        assert!(!macos::is_matching_lexhalo_menu(&unrelated));

        let target = make_menu(marker);
        assert!(macos::is_matching_lexhalo_menu(&target));
        let summary =
            macos::apply_status_menu_patch(Some(guard)).expect("必须捕获到实际构造的目标菜单");
        assert_eq!(summary.patched_items, 10);
        for &index in &IMAGE_ITEM_INDICES {
            let item = target.itemAtIndex(index).unwrap();
            let image = item.image().unwrap();
            assert!(image.isTemplate());
            assert_eq!(image.size(), NSSize::new(18.0, 18.0));
            if item.respondsToSelector(sel!(preferredImageVisibility)) {
                let visibility: isize = unsafe { msg_send![&item, preferredImageVisibility] };
                assert_eq!(visibility, 1);
                assert!(summary.visibility_applied);
            }
            assert!(!unrelated
                .itemAtIndex(index)
                .unwrap()
                .image()
                .unwrap()
                .isTemplate());
        }
        for index in [4, 10, 12, 13, 14] {
            assert!(target.itemAtIndex(index).unwrap().image().is_none());
        }
        assert!(target.itemAtIndex(4).unwrap().isSeparatorItem());
        assert!(target.itemAtIndex(10).unwrap().isSeparatorItem());
        assert!(target.itemAtIndex(13).unwrap().isSeparatorItem());
        assert_eq!(
            target.itemAtIndex(0).unwrap().keyEquivalent().to_string(),
            " "
        );
        assert_eq!(
            target.itemAtIndex(11).unwrap().keyEquivalent().to_string(),
            ","
        );
        assert!(target
            .itemAtIndex(11)
            .unwrap()
            .keyEquivalentModifierMask()
            .contains(NSEventModifierFlags::Command));

        // 构造阶段结束后的同结构菜单不得被观察者自动处理。
        let later = make_menu(marker);
        assert!(!later.itemAtIndex(0).unwrap().image().unwrap().isTemplate());
        println!(
            "原生菜单检查第 {} 轮通过：15 项菜单、10 项图像、18pt、模板与可见属性、菜单隔离、快捷键 Cmd+, 与分隔线",
            round + 1
        );
    }

    let guard = macos::capture_status_menu().unwrap();
    let malformed = make_menu(marker);
    malformed
        .itemAtIndex(0)
        .unwrap()
        .setTitle(&NSString::from_str("前缀输入翻译"));
    assert!(!macos::is_matching_lexhalo_menu(&malformed));
    assert_eq!(
        macos::apply_status_menu_patch(Some(guard)).unwrap_err(),
        "未捕获到结构匹配的状态栏菜单"
    );
    println!("原生菜单负例与捕获失败反馈检查通过");
}

#[cfg(not(target_os = "macos"))]
fn main() {
    println!("原生菜单检查仅适用于 macOS");
}
