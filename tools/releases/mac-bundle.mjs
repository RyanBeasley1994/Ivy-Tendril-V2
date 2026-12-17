// Preserve the .app directory (and therefore its Dock bookmark). Exchange the
// two Contents directories atomically on the same volume, including signatures.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

function verify(app) {
  if (!lstatSync(app).isDirectory() || !lstatSync(join(app, "Contents")).isDirectory())
    throw Error("Expected a real Forge bundle");
  const id = execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleIdentifier", join(app, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).trim();
  if (id !== "com.spacecorps.tendril.app") throw Error("Unexpected application at " + app);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
}

export function swapMacBundle(app, candidate) {
  verify(app);
  const stage = mkdtempSync(join(dirname(app), ".forge-update-"));
  const copy = join(stage, "Forge.app");
  const clean = () => rmSync(stage, { recursive: true, force: true });
  function exchange() {
    const result = execFileSync(
      "/usr/bin/osascript",
      [
        "-l",
        "JavaScript",
        "-e",
        `
      function run(paths) {
        ObjC.import("Foundation");
        ObjC.bindFunction("renamex_np", ["int", ["char *","char *","unsigned int"]]);
        return $.renamex_np(paths[0],paths[1],2); // RENAME_SWAP
      }`,
        join(app, "Contents"),
        join(copy, "Contents"),
      ],
      { encoding: "utf8" },
    );
    if (result.trim() !== "0") throw Error("Could not exchange Forge bundle contents");
  }
  try {
    mkdirSync(copy);
    execFileSync("/usr/bin/ditto", [join(candidate, "Contents"), join(copy, "Contents")]);
    verify(copy);
    exchange();
  } catch (error) {
    clean();
    throw error;
  }
  return {
    commit: clean,
    rollback() {
      exchange();
      clean();
    },
  };
}
