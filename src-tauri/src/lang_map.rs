//! Language codes for first-batch providers. Unknown codes stay explicit errors.

pub fn deepl_source(code: &str) -> Result<Option<String>, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Ok(None);
    }
    Ok(Some(deepl_source_code(&normalized)?))
}

pub fn deepl_target(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Err("DeepL 目标语言不能为自动检测".into());
    }
    deepl_target_code(&normalized)
}

fn deepl_source_code(code: &str) -> Result<String, String> {
    let mapped = match code {
        "zh" | "zh-cn" | "zh-hans" | "zh-tw" | "zh-hant" | "zh-hk" => "ZH",
        "en" | "en-us" | "en-gb" => "EN",
        "pt" | "pt-br" | "pt-pt" => "PT",
        "ja" | "jp" => "JA",
        "ko" => "KO",
        "fr" => "FR",
        "de" => "DE",
        "es" => "ES",
        "it" => "IT",
        "ru" => "RU",
        "id" => "ID",
        "tr" => "TR",
        "pl" => "PL",
        "nl" => "NL",
        "sv" => "SV",
        other => other,
    };
    accepted_deepl(mapped, code)
}

fn deepl_target_code(code: &str) -> Result<String, String> {
    let mapped = match code {
        "zh" | "zh-cn" | "zh-hans" => "ZH-HANS",
        "zh-tw" | "zh-hant" | "zh-hk" => "ZH-HANT",
        "en" => "EN",
        "en-us" => "EN-US",
        "en-gb" => "EN-GB",
        "pt" | "pt-br" => "PT-BR",
        "pt-pt" => "PT-PT",
        "ja" | "jp" => "JA",
        "ko" => "KO",
        "fr" => "FR",
        "de" => "DE",
        "es" => "ES",
        "it" => "IT",
        "ru" => "RU",
        "id" => "ID",
        "tr" => "TR",
        "pl" => "PL",
        "nl" => "NL",
        "sv" => "SV",
        other => other,
    };
    accepted_deepl(mapped, code)
}

fn accepted_deepl(mapped: &str, original: &str) -> Result<String, String> {
    match mapped {
        "ZH" | "ZH-HANS" | "ZH-HANT" | "EN" | "EN-US" | "EN-GB" | "JA" | "KO" | "FR" | "DE"
        | "ES" | "IT" | "PT" | "PT-BR" | "PT-PT" | "RU" | "ID" | "TR" | "PL" | "NL" | "SV" => {
            Ok(mapped.to_string())
        }
        _ => Err(format!("DeepL 不支持语言 {original}")),
    }
}

pub fn baidu_source(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Ok("auto".into());
    }
    baidu_code(&normalized)
}

pub fn baidu_target(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Err("百度翻译目标语言不能为自动检测".into());
    }
    baidu_code(&normalized)
}

fn baidu_code(code: &str) -> Result<String, String> {
    Ok(match code {
        "zh" | "zh-cn" | "zh-hans" => "zh".into(),
        "zh-tw" | "zh-hant" => "cht".into(),
        "en" | "en-us" | "en-gb" => "en".into(),
        "ja" | "jp" => "jp".into(),
        "ko" => "kor".into(),
        "fr" => "fra".into(),
        "de" => "de".into(),
        "es" => "spa".into(),
        "it" => "it".into(),
        "pt" | "pt-br" => "pt".into(),
        "ru" => "ru".into(),
        "id" => "id".into(),
        "th" => "th".into(),
        "vi" => "vie".into(),
        other => return Err(format!("百度翻译不支持语言 {other}")),
    })
}

pub fn openai_lang_label(code: &str) -> String {
    match normalize(code).as_str() {
        "auto" | "" => "auto-detect".into(),
        "zh" | "zh-cn" | "zh-hans" => "Simplified Chinese".into(),
        "zh-tw" | "zh-hant" => "Traditional Chinese".into(),
        "en" | "en-us" | "en-gb" => "English".into(),
        "ja" | "jp" => "Japanese".into(),
        "ko" => "Korean".into(),
        other => other.to_string(),
    }
}

pub fn azure_source(code: &str) -> Result<Option<String>, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Ok(None);
    }
    azure_code(&normalized).map(Some)
}

pub fn azure_target(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Err("Azure 目标语言不能为自动检测".into());
    }
    azure_code(&normalized)
}

fn azure_code(code: &str) -> Result<String, String> {
    match code {
        "zh" | "zh-cn" | "zh-hans" => Ok("zh-Hans".into()),
        "zh-tw" | "zh-hant" | "zh-hk" => Ok("zh-Hant".into()),
        "en" | "en-us" | "en-gb" => Ok("en".into()),
        "ja" | "jp" => Ok("ja".into()),
        "ko" => Ok("ko".into()),
        "fr" => Ok("fr".into()),
        "de" => Ok("de".into()),
        "es" => Ok("es".into()),
        "it" => Ok("it".into()),
        "pt" | "pt-br" | "pt-pt" => Ok("pt".into()),
        "ru" => Ok("ru".into()),
        "id" => Ok("id".into()),
        "th" => Ok("th".into()),
        "vi" => Ok("vi".into()),
        "ar" => Ok("ar".into()),
        other => Err(format!("Azure Translator 不支持语言 {other}")),
    }
}

pub fn google_source(code: &str) -> Result<Option<String>, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Ok(None);
    }
    google_code(&normalized).map(Some)
}

pub fn google_target(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Err("Google 翻译目标语言不能为自动检测".into());
    }
    google_code(&normalized)
}

fn google_code(code: &str) -> Result<String, String> {
    match code {
        "zh" | "zh-cn" | "zh-hans" => Ok("zh-CN".into()),
        "zh-tw" | "zh-hant" | "zh-hk" => Ok("zh-TW".into()),
        "en" | "en-us" | "en-gb" => Ok("en".into()),
        "ja" | "jp" => Ok("ja".into()),
        "ko" => Ok("ko".into()),
        "fr" => Ok("fr".into()),
        "de" => Ok("de".into()),
        "es" => Ok("es".into()),
        "it" => Ok("it".into()),
        "pt" | "pt-br" | "pt-pt" => Ok("pt".into()),
        "ru" => Ok("ru".into()),
        "id" => Ok("id".into()),
        "th" => Ok("th".into()),
        "vi" => Ok("vi".into()),
        "ar" => Ok("ar".into()),
        other => Err(format!("Google 翻译不支持语言 {other}")),
    }
}

pub fn youdao_source(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Ok("auto".into());
    }
    youdao_code(&normalized)
}

pub fn youdao_target(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Err("有道翻译目标语言不能为自动检测".into());
    }
    youdao_code(&normalized)
}

fn youdao_code(code: &str) -> Result<String, String> {
    match code {
        "zh" | "zh-cn" | "zh-hans" => Ok("zh-CHS".into()),
        "zh-tw" | "zh-hant" | "zh-hk" => Ok("zh-CHT".into()),
        "en" | "en-us" | "en-gb" => Ok("en".into()),
        "ja" | "jp" => Ok("ja".into()),
        "ko" => Ok("ko".into()),
        "fr" => Ok("fr".into()),
        "de" => Ok("de".into()),
        "es" => Ok("es".into()),
        "it" => Ok("it".into()),
        "pt" | "pt-br" | "pt-pt" => Ok("pt".into()),
        "ru" => Ok("ru".into()),
        "id" => Ok("id".into()),
        "th" => Ok("th".into()),
        "vi" => Ok("vi".into()),
        "ar" => Ok("ar".into()),
        other => Err(format!("有道翻译不支持语言 {other}")),
    }
}

pub fn caiyun_source(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Ok("auto".into());
    }
    caiyun_code(&normalized)
}

pub fn caiyun_target(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Err("彩云小译目标语言不能为自动检测".into());
    }
    caiyun_code(&normalized)
}

fn caiyun_code(code: &str) -> Result<String, String> {
    match code {
        "zh" | "zh-cn" | "zh-hans" | "zh-tw" | "zh-hant" | "zh-hk" => Ok("zh".into()),
        "en" | "en-us" | "en-gb" => Ok("en".into()),
        "ja" | "jp" => Ok("ja".into()),
        other => Err(format!("彩云小译不支持语言 {other}")),
    }
}

pub fn niutrans_source(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Ok("auto".into());
    }
    niutrans_code(&normalized)
}

pub fn niutrans_target(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Err("小牛翻译目标语言不能为自动检测".into());
    }
    niutrans_code(&normalized)
}

fn niutrans_code(code: &str) -> Result<String, String> {
    match code {
        "zh" | "zh-cn" | "zh-hans" => Ok("zh".into()),
        "zh-tw" | "zh-hant" | "zh-hk" => Ok("cht".into()),
        "en" | "en-us" | "en-gb" => Ok("en".into()),
        "ja" | "jp" => Ok("ja".into()),
        "ko" => Ok("ko".into()),
        "fr" => Ok("fr".into()),
        "de" => Ok("de".into()),
        "es" => Ok("es".into()),
        "it" => Ok("it".into()),
        "pt" | "pt-br" | "pt-pt" => Ok("pt".into()),
        "ru" => Ok("ru".into()),
        "id" => Ok("id".into()),
        "th" => Ok("th".into()),
        "vi" => Ok("vi".into()),
        "ar" => Ok("ar".into()),
        other => Err(format!("小牛翻译不支持语言 {other}")),
    }
}

pub fn tencent_source(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Ok("auto".into());
    }
    tencent_code(&normalized)
}

pub fn tencent_target(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Err("腾讯云 TMT 目标语言不能为自动检测".into());
    }
    tencent_code(&normalized)
}

fn tencent_code(code: &str) -> Result<String, String> {
    match code {
        "zh" | "zh-cn" | "zh-hans" => Ok("zh".into()),
        "zh-tw" | "zh-hant" | "zh-hk" => Ok("zh-TW".into()),
        "en" | "en-us" | "en-gb" => Ok("en".into()),
        "ja" | "jp" => Ok("ja".into()),
        "ko" => Ok("ko".into()),
        "fr" => Ok("fr".into()),
        "de" => Ok("de".into()),
        "es" => Ok("es".into()),
        "it" => Ok("it".into()),
        "tr" => Ok("tr".into()),
        "ru" => Ok("ru".into()),
        "pt" | "pt-br" | "pt-pt" => Ok("pt".into()),
        "vi" => Ok("vi".into()),
        "id" => Ok("id".into()),
        "th" => Ok("th".into()),
        "ms" => Ok("ms".into()),
        "ar" => Ok("ar".into()),
        "hi" => Ok("hi".into()),
        other => Err(format!("腾讯云 TMT 不支持语言 {other}")),
    }
}

pub fn aliyun_source(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Ok("auto".into());
    }
    aliyun_code(&normalized)
}

pub fn aliyun_target(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Err("阿里云翻译目标语言不能为自动检测".into());
    }
    aliyun_code(&normalized)
}

fn aliyun_code(code: &str) -> Result<String, String> {
    match code {
        "zh" | "zh-cn" | "zh-hans" => Ok("zh".into()),
        "zh-tw" | "zh-hant" | "zh-hk" => Ok("zh-tw".into()),
        "en" | "en-us" | "en-gb" => Ok("en".into()),
        "ja" | "jp" => Ok("ja".into()),
        "ko" => Ok("ko".into()),
        "fr" => Ok("fr".into()),
        "es" => Ok("es".into()),
        "ru" => Ok("ru".into()),
        "de" => Ok("de".into()),
        "it" => Ok("it".into()),
        "tr" => Ok("tr".into()),
        "pt" | "pt-br" | "pt-pt" => Ok("pt".into()),
        "vi" => Ok("vi".into()),
        "id" => Ok("id".into()),
        "th" => Ok("th".into()),
        "ms" => Ok("ms".into()),
        "ar" => Ok("ar".into()),
        "hi" => Ok("hi".into()),
        other => Err(format!("阿里云翻译不支持语言 {other}")),
    }
}

pub fn volcengine_source(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Ok("".into());
    }
    volcengine_code(&normalized)
}

pub fn volcengine_target(code: &str) -> Result<String, String> {
    let normalized = normalize(code);
    if normalized == "auto" || normalized.is_empty() {
        return Err("火山引擎翻译目标语言不能为自动检测".into());
    }
    volcengine_code(&normalized)
}

fn volcengine_code(code: &str) -> Result<String, String> {
    match code {
        "zh" | "zh-cn" | "zh-hans" => Ok("zh".into()),
        "zh-tw" | "zh-hant" | "zh-hk" => Ok("zh-Hant".into()),
        "en" | "en-us" | "en-gb" => Ok("en".into()),
        "ja" | "jp" => Ok("ja".into()),
        "ko" => Ok("ko".into()),
        "fr" => Ok("fr".into()),
        "de" => Ok("de".into()),
        "es" => Ok("es".into()),
        "it" => Ok("it".into()),
        "ru" => Ok("ru".into()),
        "pt" | "pt-br" | "pt-pt" => Ok("pt".into()),
        "vi" => Ok("vi".into()),
        "id" => Ok("id".into()),
        "th" => Ok("th".into()),
        "ms" => Ok("ms".into()),
        "ar" => Ok("ar".into()),
        "hi" => Ok("hi".into()),
        other => Err(format!("火山引擎翻译不支持语言 {other}")),
    }
}

fn normalize(code: &str) -> String {
    code.trim().replace('_', "-").to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_common_pairs() {
        assert_eq!(deepl_target("zh-CN").unwrap(), "ZH-HANS");
        assert_eq!(deepl_source("zh-CN").unwrap(), Some("ZH".into()));
        assert_eq!(deepl_source("pt-BR").unwrap(), Some("PT".into()));
        assert_eq!(deepl_target("en-GB").unwrap(), "EN-GB");
        assert_eq!(deepl_target("pt-BR").unwrap(), "PT-BR");
        assert_eq!(baidu_target("zh-CN").unwrap(), "zh");
        assert_eq!(baidu_source("auto").unwrap(), "auto");
        assert!(deepl_target("auto").is_err());
        assert!(baidu_target("xx").is_err());

        // Azure
        assert_eq!(azure_target("zh-CN").unwrap(), "zh-Hans");
        assert_eq!(azure_target("zh-TW").unwrap(), "zh-Hant");
        assert_eq!(azure_source("auto").unwrap(), None);
        assert_eq!(azure_source("en").unwrap(), Some("en".into()));
        assert!(azure_target("auto").is_err());

        // Google
        assert_eq!(google_target("zh-CN").unwrap(), "zh-CN");
        assert_eq!(google_target("zh-TW").unwrap(), "zh-TW");
        assert_eq!(google_source("auto").unwrap(), None);
        assert_eq!(google_source("en").unwrap(), Some("en".into()));
        assert!(google_target("auto").is_err());

        // Youdao
        assert_eq!(youdao_target("zh-CN").unwrap(), "zh-CHS");
        assert_eq!(youdao_target("zh-TW").unwrap(), "zh-CHT");
        assert_eq!(youdao_source("auto").unwrap(), "auto");
        assert_eq!(youdao_source("en").unwrap(), "en");
        assert!(youdao_target("auto").is_err());

        // Caiyun
        assert_eq!(caiyun_target("zh-CN").unwrap(), "zh");
        assert_eq!(caiyun_target("en").unwrap(), "en");
        assert_eq!(caiyun_source("auto").unwrap(), "auto");
        assert!(caiyun_target("auto").is_err());
        assert!(caiyun_target("fr").is_err());

        // Niutrans
        assert_eq!(niutrans_target("zh-CN").unwrap(), "zh");
        assert_eq!(niutrans_target("zh-TW").unwrap(), "cht");
        assert_eq!(niutrans_source("auto").unwrap(), "auto");
        assert_eq!(niutrans_source("en").unwrap(), "en");
        assert!(niutrans_target("auto").is_err());

        // Tencent TMT
        assert_eq!(tencent_target("zh-CN").unwrap(), "zh");
        assert_eq!(tencent_target("zh-TW").unwrap(), "zh-TW");
        assert_eq!(tencent_target("zh_TW").unwrap(), "zh-TW");
        assert_eq!(tencent_target("zh-Hant").unwrap(), "zh-TW");
        assert_eq!(tencent_target("en").unwrap(), "en");
        assert_eq!(tencent_target("ja").unwrap(), "ja");
        assert_eq!(tencent_source("auto").unwrap(), "auto");
        assert_eq!(tencent_source("").unwrap(), "auto");
        assert_eq!(tencent_source("en").unwrap(), "en");
        assert!(tencent_target("auto").is_err());
        assert!(tencent_target("invalid-lang").is_err());

        // Aliyun MT
        assert_eq!(aliyun_target("zh-CN").unwrap(), "zh");
        assert_eq!(aliyun_target("zh-TW").unwrap(), "zh-tw");
        assert_eq!(aliyun_target("en").unwrap(), "en");
        assert_eq!(aliyun_target("ja").unwrap(), "ja");
        assert_eq!(aliyun_source("auto").unwrap(), "auto");
        assert_eq!(aliyun_source("").unwrap(), "auto");
        assert_eq!(aliyun_source("en").unwrap(), "en");
        assert!(aliyun_target("auto").is_err());
        assert!(aliyun_target("invalid-lang").is_err());

        // Volcengine Translate
        assert_eq!(volcengine_target("zh-CN").unwrap(), "zh");
        assert_eq!(volcengine_target("zh-TW").unwrap(), "zh-Hant");
        assert_eq!(volcengine_target("en").unwrap(), "en");
        assert_eq!(volcengine_target("ja").unwrap(), "ja");
        assert_eq!(volcengine_source("auto").unwrap(), "");
        assert_eq!(volcengine_source("").unwrap(), "");
        assert_eq!(volcengine_source("en").unwrap(), "en");
        assert!(volcengine_target("auto").is_err());
        assert!(volcengine_target("invalid-lang").is_err());
    }
}
