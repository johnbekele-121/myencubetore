//! In-process Python binding over engine-core: `mye_engine.call(json) -> json`.
//!
//! The PyO3 glue is behind the `python` feature (enabled by maturin) so that
//! `cargo test --workspace` does not need to link libpython.

use std::panic::{catch_unwind, AssertUnwindSafe};

/// Envelope JSON in, envelope JSON out. Never panics: a panic inside an
/// engine becomes `{"error":{"code":"engine_crash","message":...}}`.
pub fn call(json: &str) -> String {
    match catch_unwind(AssertUnwindSafe(|| engine_core::dispatch_json(json))) {
        Ok(out) => out,
        Err(payload) => {
            let msg = payload
                .downcast_ref::<&str>()
                .map(|s| (*s).to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "engine panicked".to_string());
            crash_envelope(&msg)
        }
    }
}

fn crash_envelope(message: &str) -> String {
    serde_json::json!({"ok": false, "error": {"code": "engine_crash", "message": message}})
        .to_string()
}

#[cfg(feature = "python")]
mod py {
    use pyo3::prelude::*;

    #[pyfunction]
    fn call(py: Python<'_>, envelope_json: String) -> String {
        py.detach(|| super::call(&envelope_json))
    }

    #[pymodule]
    fn mye_engine(m: &Bound<'_, PyModule>) -> PyResult<()> {
        m.add_function(wrap_pyfunction!(call, m)?)?;
        m.add("__version__", env!("CARGO_PKG_VERSION"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn filter_ok() {
        let out = super::call(r#"{"op":"sensitivity.filter","input":{"text":"Hello."}}"#);
        assert!(out.contains("\"ok\":true"), "{out}");
    }

    #[test]
    fn unknown_op_is_error_envelope() {
        let out = super::call(r#"{"op":"nope.nope","input":{}}"#);
        assert!(out.contains("\"error\""), "{out}");
    }

    #[test]
    fn garbage_is_error_envelope() {
        assert!(super::call("not json").contains("\"error\""));
    }

    #[test]
    fn crash_envelope_shape() {
        let v: serde_json::Value = serde_json::from_str(&super::crash_envelope("x")).unwrap();
        assert_eq!(v["error"]["code"], "engine_crash");
    }
}
