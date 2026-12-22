use std::process::{Command, Stdio};

fn run_cli(request: &str) -> std::process::Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_lexhalo-engine"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn lexhalo-engine");
    std::io::Write::write_all(child.stdin.as_mut().expect("stdin"), request.as_bytes())
        .expect("write request");
    child.wait_with_output().expect("wait for lexhalo-engine")
}

#[test]
fn cli_emits_one_line_data_envelope() {
    let output = run_cli(r#"{"command":"get_app_info"}"#);
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).expect("UTF-8 stdout");
    assert_eq!(
        stdout.lines().count(),
        1,
        "stdout must contain one JSON line"
    );
    let response: serde_json::Value = serde_json::from_str(stdout.trim()).expect("JSON envelope");
    assert_eq!(response["data"]["name"], "LexHalo");
    assert!(response.get("error").is_none());
    assert!(
        output.stderr.is_empty(),
        "successful requests need no diagnostics"
    );
}

#[test]
fn cli_emits_one_line_error_and_diagnostic_for_unknown_command() {
    let output = run_cli(r#"{"command":"translate"}"#);
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).expect("UTF-8 stdout");
    assert_eq!(
        stdout.lines().count(),
        1,
        "stdout must contain one JSON line"
    );
    let response: serde_json::Value = serde_json::from_str(stdout.trim()).expect("JSON envelope");
    assert_eq!(response["error"]["code"], "unknown_command");
    assert!(response.get("data").is_none());
    let stderr = String::from_utf8(output.stderr).expect("UTF-8 stderr");
    assert!(stderr.contains("unknown_command"));
}
