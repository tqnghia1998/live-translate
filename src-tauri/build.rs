fn main() {
    // Link clang's macOS runtime when building with LTO / -nodefaultlibs so static
    // Objective-C++ dependencies (e.g. ort CoreML EP's @available checks) resolve
    // `___isPlatformVersionAtLeast`.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        if let Ok(output) = std::process::Command::new("clang")
            .arg("--print-resource-dir")
            .output()
        {
            if output.status.success() {
                let dir = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let darwin_lib = format!("{dir}/lib/darwin");
                if std::path::Path::new(&darwin_lib)
                    .join("libclang_rt.osx.a")
                    .exists()
                {
                    println!("cargo:rustc-link-search=native={darwin_lib}");
                    println!("cargo:rustc-link-lib=static=clang_rt.osx");
                }
            }
        }
    }
    tauri_build::build()
}
