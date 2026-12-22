use lexhalo_core::subtitles::{
    apply_translated_segments, build_translate_segments, parse_subtitle, reconstruct_full_text,
    render_subtitle, MissingTranslationPolicy, SubtitleFormat, SubtitleRenderMode,
    TranslateSegment,
};

const SRT: &str =
    "2\n00:00:02,000 --> 00:00:03,000\nSecond\n\n1\n00:00:00,000 --> 00:00:01,000\nFirst\n";
const VTT: &str =
    "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n\n00:00:01.000 --> 00:00:02.000\nWorld\n";

#[test]
fn srt_roundtrip_sorts_by_timeline() {
    let cues = parse_subtitle(SRT.as_bytes(), SubtitleFormat::Srt).unwrap();
    assert_eq!(cues.len(), 2);
    assert_eq!(cues[0].source_text, "First");
    assert_eq!(cues[1].source_text, "Second");
    assert_eq!(cues[0].id, "1");
    assert_eq!(cues[1].id, "2");
    let rendered = render_subtitle(
        &cues,
        SubtitleFormat::Srt,
        SubtitleRenderMode::Source,
        MissingTranslationPolicy::Fail,
    )
    .unwrap();
    assert!(rendered.starts_with("1\n00:00:00,000 --> 00:00:01,000\nFirst"));
    assert!(rendered.contains("2\n00:00:02,000 --> 00:00:03,000\nSecond"));
}

#[test]
fn vtt_roundtrip_keeps_ids_and_order() {
    let cues = parse_subtitle(VTT.as_bytes(), SubtitleFormat::Vtt).unwrap();
    let segments = build_translate_segments(&cues);
    assert_eq!(reconstruct_full_text(&segments), "Hello\n\nWorld");
    let rendered = render_subtitle(
        &cues,
        SubtitleFormat::Vtt,
        SubtitleRenderMode::Source,
        MissingTranslationPolicy::Fail,
    )
    .unwrap();
    assert!(rendered.starts_with("WEBVTT\n\n"));
    assert!(rendered.contains("00:00:00.000 --> 00:00:01.000\nHello"));
}

#[test]
fn missing_translation_fails_export() {
    let cues = parse_subtitle(SRT.as_bytes(), SubtitleFormat::Srt).unwrap();
    let error = render_subtitle(
        &cues,
        SubtitleFormat::Srt,
        SubtitleRenderMode::Target,
        MissingTranslationPolicy::Fail,
    )
    .unwrap_err();
    assert_eq!(error.code, "missing_translation");
}

#[test]
fn cancel_keeps_completed_cues() {
    let mut cues = parse_subtitle(SRT.as_bytes(), SubtitleFormat::Srt).unwrap();
    let first_id = cues[0].id.clone();
    apply_translated_segments(
        &mut cues,
        &[TranslateSegment {
            id: first_id,
            order: 0,
            text: "第一".into(),
            separator: None,
            prefix: None,
            total_chunks: Some(2),
        }],
    );
    assert_eq!(cues[0].target_text.as_deref(), Some("第一"));
    assert!(cues[1].target_text.is_none());
}

#[test]
fn oversized_file_is_rejected() {
    let mut huge = String::new();
    for index in 0..2001 {
        huge.push_str(&format!(
            "{}\n00:00:{:02},000 --> 00:00:{:02},500\nline\n\n",
            index + 1,
            index % 50,
            index % 50
        ));
    }
    let error = parse_subtitle(huge.as_bytes(), SubtitleFormat::Srt).unwrap_err();
    assert_eq!(error.code, "limit_exceeded");
}
