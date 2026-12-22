//! 仅在主线程构造状态栏菜单期间收集原生菜单，并设置目标图像的模板与显示属性。

use std::cell::RefCell;

use objc2::rc::Retained;
use objc2::{define_class, msg_send, sel, DefinedClass};
use objc2_app_kit::{NSMenu, NSMenuDidAddItemNotification};
use objc2_foundation::{
    MainThreadMarker, NSNotification, NSNotificationCenter, NSObject, NSObjectProtocol,
};

#[path = "layout.rs"]
pub mod layout;
use layout::{IMAGE_ITEM_INDICES, STATUS_MENU_ITEMS};

#[derive(Default)]
struct MenuObserverIvars {
    menus: RefCell<Vec<Retained<NSMenu>>>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = objc2::MainThreadOnly]
    #[name = "LexHaloStatusMenuObserver"]
    #[ivars = MenuObserverIvars]
    struct LexHaloStatusMenuObserver;

    impl LexHaloStatusMenuObserver {
        #[unsafe(method(onMenuDidAddItem:))]
        fn on_menu_did_add_item(&self, notification: &NSNotification) {
            if MainThreadMarker::new().is_none() {
                return;
            }
            let Some(object) = notification.object() else { return; };
            let Ok(menu) = object.downcast::<NSMenu>() else { return; };
            let Ok(mut menus) = self.ivars().menus.try_borrow_mut() else { return; };
            if !menus.iter().any(|existing| Retained::as_ptr(existing) == Retained::as_ptr(&menu)) {
                menus.push(menu);
            }
        }
    }
);

pub(super) struct StatusMenuCaptureGuard {
    center: Retained<NSNotificationCenter>,
    observer: Retained<LexHaloStatusMenuObserver>,
}

impl StatusMenuCaptureGuard {
    fn begin(marker: MainThreadMarker) -> Self {
        let allocated = marker.alloc().set_ivars(MenuObserverIvars::default());
        // 初始化当前主线程分配的原生观察者。
        let observer: Retained<LexHaloStatusMenuObserver> =
            unsafe { msg_send![super(allocated), init] };
        let center = NSNotificationCenter::defaultCenter();
        // 观察者由 guard 持有，Drop 在观察者释放前注销。
        unsafe {
            center.addObserver_selector_name_object(
                &observer,
                sel!(onMenuDidAddItem:),
                Some(NSMenuDidAddItemNotification),
                None,
            );
        }
        Self { center, observer }
    }

    fn take_menus(self) -> Vec<Retained<NSMenu>> {
        let menus = self.observer.ivars().menus.borrow().clone();
        drop(self);
        menus
    }
}

impl Drop for StatusMenuCaptureGuard {
    fn drop(&mut self) {
        // 当前 guard 仅可在主线程使用和释放。
        unsafe { self.center.removeObserver(&self.observer) };
    }
}

pub(super) fn capture_status_menu() -> Option<StatusMenuCaptureGuard> {
    MainThreadMarker::new().map(StatusMenuCaptureGuard::begin)
}

pub(super) fn is_matching_lexhalo_menu(menu: &NSMenu) -> bool {
    if menu.numberOfItems() != STATUS_MENU_ITEMS.len() as isize {
        return false;
    }
    STATUS_MENU_ITEMS
        .iter()
        .enumerate()
        .all(|(index, expected)| {
            let Some(item) = menu.itemAtIndex(index as isize) else {
                return false;
            };
            if expected.is_separator {
                item.isSeparatorItem() && item.image().is_none()
            } else {
                !item.isSeparatorItem()
                    && item.title().to_string() == expected.title
                    && item.image().is_some() == expected.has_image
            }
        })
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct PatchSummary {
    pub patched_items: usize,
    pub visibility_applied: bool,
}

pub(super) fn apply_status_menu_patch(
    guard: Option<StatusMenuCaptureGuard>,
) -> Result<PatchSummary, &'static str> {
    let guard = guard.ok_or("状态栏菜单未在主线程构造")?;
    let menus = guard.take_menus();
    let menu = menus
        .iter()
        .find(|menu| is_matching_lexhalo_menu(menu))
        .ok_or("未捕获到结构匹配的状态栏菜单")?;
    let mut summary = PatchSummary::default();
    let visibility_selector = sel!(setPreferredImageVisibility:);
    for &index in &IMAGE_ITEM_INDICES {
        let item = menu.itemAtIndex(index).expect("目标菜单项已匹配");
        let image = item.image().expect("目标菜单图像已匹配");
        image.setTemplate(true);
        if item.respondsToSelector(visibility_selector) {
            // NSMenuItemImageVisibilityVisible 的原生枚举值为 1。
            unsafe {
                let _: () = msg_send![&item, setPreferredImageVisibility: 1isize];
            }
            summary.visibility_applied = true;
        }
        summary.patched_items += 1;
    }
    Ok(summary)
}
