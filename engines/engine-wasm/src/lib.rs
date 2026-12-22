//! WASM binding for apps/web: `dispatch(json) -> json` over engine-core.
//!
//! Build: `wasm-pack build engines/engine-wasm --target web --release`.
//! On non-wasm targets only the plain Rust function is compiled, so
//! `cargo check --workspace` works on any host.

/// JSON string in, engine-core envelope out.
pub fn dispatch(json: &str) -> String {
    engine_core::dispatch_json(json)
}

#[cfg(target_arch = "wasm32")]
mod bindings {
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen(js_name = dispatch)]
    pub fn dispatch_js(json: &str) -> String {
        super::dispatch(json)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn host_dispatch_works() {
        assert!(
            super::dispatch(r#"{"op":"sensitivity.filter","input":{"text":"Hello."}}"#)
                .contains("\"ok\":true")
        );
    }
}
