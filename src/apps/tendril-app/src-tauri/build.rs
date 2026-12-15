fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        use std::{env, process::Command};
        let out = env::var("OUT_DIR").unwrap();
        let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
            "aarch64" => "arm64",
            "x86_64" => "x86_64",
            _ => panic!("Unsupported Mac architecture"),
        };
        let object = format!("{out}/voice.o");
        println!("cargo:rerun-if-changed=src/voice.m");
        println!("cargo:rerun-if-changed=Info.plist");
        assert!(Command::new("xcrun")
            .args([
                "clang",
                "-arch",
                arch,
                "-fobjc-arc",
                "-fblocks",
                "-mmacosx-version-min=11.0",
                "-c",
                "src/voice.m",
                "-o",
                &object
            ])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("xcrun")
            .args(["ar", "rcs", &format!("{out}/libforgevoice.a"), &object])
            .status()
            .unwrap()
            .success());
        println!("cargo:rustc-link-search=native={out}");
        println!("cargo:rustc-link-lib=static=forgevoice");
        for framework in ["AppKit", "Speech", "AVFoundation", "Foundation"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    tauri_build::build()
}
