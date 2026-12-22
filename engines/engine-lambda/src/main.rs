//! AWS Lambda entry point: the invoke payload is an `EngineCall`, the response
//! is the engine-core envelope. The only crate allowed to do I/O.
//!
//! Build for Lambda: `cargo lambda build -p engine-lambda --release --arm64`.

use lambda_runtime::{service_fn, Error, LambdaEvent};
use serde_json::Value;

async fn handle(event: LambdaEvent<Value>) -> Result<Value, Error> {
    Ok(engine_core::dispatch_value(event.payload))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    lambda_runtime::run(service_fn(handle)).await
}
