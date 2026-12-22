# LexHalo native capture PoC

This standalone crate is the native side of a cross-platform capture prototype.
It has no GUI and does not write image files. `monitors()` enumerates actual
`xcap 0.9.8` monitor metadata; `capture(id)` returns `{ data_url, width,
height, monitor }` with an in-memory PNG data URL.

The pre-capture monitor dimensions are bounded at 40 MP and the encoded PNG is
bounded at 20 MiB. macOS capture uses `CGPreflightScreenCaptureAccess` as a
read-only check and returns a permission error without requesting access. Other
platforms leave permission decisions to their xcap backend.

`xcap 0.9.8` `Monitor::all()` yields owned `Monitor` values; `monitors()` maps
them by reference. The PoC does not call `capture()` during tests. A real macOS
or Windows run still needs platform permission, display/DPI, selection-coordinate,
and Tauri bridge validation. The fullscreen overlay lives in `src-tauri/`, not
this crate.
