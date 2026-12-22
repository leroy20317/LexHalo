//! 共享的状态栏菜单项定义与布局。
//! 提供菜单项标识、标题、图像标记与分隔线属性，以及图像项索引列表。

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatusMenuItemDef {
    pub id: Option<&'static str>,
    pub title: &'static str,
    pub has_image: bool,
    pub is_separator: bool,
}

pub const STATUS_MENU_ITEMS: [StatusMenuItemDef; 15] = [
    StatusMenuItemDef {
        id: Some("input"),
        title: "输入翻译",
        has_image: true,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: Some("selection"),
        title: "划词翻译",
        has_image: true,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: Some("screenshot-translate"),
        title: "截图翻译",
        has_image: true,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: Some("clipboard-translate"),
        title: "剪贴板翻译",
        has_image: true,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: None,
        title: "",
        has_image: false,
        is_separator: true,
    },
    StatusMenuItemDef {
        id: Some("screenshot-ocr"),
        title: "截图识字",
        has_image: true,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: Some("silent-screenshot-ocr"),
        title: "静默截图 OCR",
        has_image: true,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: Some("file-ocr"),
        title: "选择图片 OCR",
        has_image: true,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: Some("clipboard-ocr"),
        title: "剪贴板图片 OCR",
        has_image: true,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: Some("show-ocr-window"),
        title: "显示 OCR 窗口",
        has_image: true,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: None,
        title: "",
        has_image: false,
        is_separator: true,
    },
    StatusMenuItemDef {
        id: Some("settings"),
        title: "偏好设置…",
        has_image: true,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: Some("check-update"),
        title: "检查更新",
        has_image: false,
        is_separator: false,
    },
    StatusMenuItemDef {
        id: None,
        title: "",
        has_image: false,
        is_separator: true,
    },
    StatusMenuItemDef {
        id: Some("quit"),
        title: "退出 LexHalo",
        has_image: false,
        is_separator: false,
    },
];

pub const IMAGE_ITEM_INDICES: [isize; 10] = [0, 1, 2, 3, 5, 6, 7, 8, 9, 11];
