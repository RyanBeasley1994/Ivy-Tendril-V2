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
        let reply = format!("{out}/reply.o");
        println!("cargo:rerun-if-changed=src/VoiceReply.swift");
        let target = format!("{arch}-apple-macosx11.0");
        assert!(Command::new("xcrun")
            .args([
                "swiftc",
                "-parse-as-library",
                "-target",
                &target,
                "-module-cache-path",
                &format!("{out}/swift-cache"),
                "-emit-object",
                "src/VoiceReply.swift",
                "-o",
                &reply
            ])
            .status()
            .unwrap()
            .success());
        let xcrun = |args: &[&str]| {
            let result = Command::new("xcrun").args(args).output().unwrap();
            assert!(result.status.success());
            String::from_utf8(result.stdout).unwrap().trim().to_owned()
        };
        let compiler = std::path::PathBuf::from(xcrun(&["--find", "swiftc"]));
        let toolchain = compiler.parent().unwrap().parent().unwrap();
        println!(
            "cargo:rustc-link-search=native={}/lib/swift/macosx",
            toolchain.display()
        );
        println!(
            "cargo:rustc-link-search=native={}/usr/lib/swift",
            xcrun(&["--show-sdk-path"])
        );
        // The macOS 11 deployment target weak-links @rpath/libswift_Concurrency.
        // Rust's linker driver doesn't add the system Swift runtime path.
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
        // FoundationModels ships only in the macOS 26+ SDK; VoiceReply.swift guards it with
        // canImport, so link it only when the active SDK actually has it.
        let sdk = xcrun(&["--show-sdk-path"]);
        if std::path::Path::new(&format!(
            "{sdk}/System/Library/Frameworks/FoundationModels.framework"
        ))
        .exists()
        {
            println!("cargo:rustc-link-arg=-Wl,-weak_framework,FoundationModels");
        }
        assert!(Command::new("xcrun")
            .args([
                "ar",
                "rcs",
                &format!("{out}/libforgevoice.a"),
                &object,
                &reply
            ])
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
