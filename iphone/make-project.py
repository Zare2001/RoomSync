#!/usr/bin/env python3
"""Writes RoomSync.xcodeproj from what is in App/, Shared/, Broadcast/ and Icons/. Run it again after adding or removing a file:
     python3 iphone/make-project.py
App/ is the app, Broadcast/ the extension that gets the sound of other apps, Shared/ goes into both. Without Broadcast/ there is
only the app.
Needs nothing but Python 3. The same files always give the same project (stable ids, sorted lists).
Server/ and Frameworks/NodeMobile.xcframework are named in the project but are not in this folder: the installer puts
them into its own copy of the project. So build with the installer, or open that copy in Xcode (see README.md)."""
import hashlib
import plistlib
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
NAME = "RoomSync"
EXT = "RoomSyncBroadcast"
VERSION, BUILD = "1.0", "1"  # the same in both parts, or iOS refuses the app
APP_ID = "dev.roomsync.app.$(DEVELOPMENT_TEAM:lower)"  # the installer writes the team into its copy
MIN_IOS = "16.4"  # the installer has the same number: MIN_IOS in "Install on iPhone.command"
PROJ = HERE / f"{NAME}.xcodeproj"
KNOWN_FRAMEWORKS = {"UIKit", "WebKit", "Network", "AVFoundation", "AVFAudio", "Security", "CoreAudio", "Foundation", "CoreFoundation",
                    "CoreGraphics", "QuartzCore", "CoreHaptics", "AudioToolbox", "SystemConfiguration", "CoreMedia",
                    "CoreImage", "CoreText", "CallKit", "CoreMotion", "SafariServices", "Vision", "MediaPlayer", "UserNotifications", "UniformTypeIdentifiers", "Accelerate",
                    "ReplayKit", "ScreenCaptureKit"}
WEAK = {"ScreenCaptureKit"}  # newer than MIN_IOS: the app must start without it
TYPES = {".h": "sourcecode.c.h", ".m": "sourcecode.c.objc", ".c": "sourcecode.c.c", ".mm": "sourcecode.cpp.objcpp",
         ".plist": "text.plist.xml", ".xcprivacy": "text.xml", ".entitlements": "text.plist.entitlements", ".png": "image.png",
         ".html": "text.html", ".js": "sourcecode.javascript", ".css": "text.css", ".json": "text.json",
         ".strings": "text.plist.strings", ".caf": "file", ".wav": "audio.wav", ".md": "net.daringfireball.markdown"}
ENGINE = "NodeMobile"  # Node.js for iOS, embedded in the app and signed with it
SERVER = "Server"  # a whole folder that goes into the app as it is
NOT_FRAMEWORKS = {"CommonCrypto", "sys", "os", "arpa", "net", "netinet", "mach", "objc", "dispatch", "pthread", "libkern"}  # part of the system library
SOURCES = {".m", ".c", ".mm"}
NOT_COPIED = SOURCES | {".h", ".entitlements", ".md"}


def oid(key):
    """24 hex digits, stable for a given key."""
    return hashlib.sha256(f"roomsync/{key}".encode()).hexdigest()[:24].upper()


def q(value):
    """A value in the project file's own notation."""
    if isinstance(value, (list, tuple)):
        return "(" + "".join(f"{q(v)}, " for v in value) + ")"
    if isinstance(value, dict):
        return "{" + "".join(f"{q(k)} = {q(v)}; " for k, v in value.items()) + "}"
    text = str(value)
    if re.fullmatch(r"[A-Za-z0-9_./]+", text) and "//" not in text:
        return text
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'


def visible(path, root):
    return path.is_file() and not any(p.startswith(".") for p in path.relative_to(root).parts)


def files_in(folder):
    return sorted((p for p in folder.rglob("*") if visible(p, folder)), key=lambda p: p.as_posix()) if folder.is_dir() else []


def check_plist(path):
    info = plistlib.loads(path.read_bytes())
    for key, wanted, setting in (("CFBundleShortVersionString", VERSION, "$(MARKETING_VERSION)"), ("CFBundleVersion", BUILD, "$(CURRENT_PROJECT_VERSION)")):
        if info.get(key) not in (wanted, setting):
            sys.exit(f"{path.relative_to(HERE)}: {key} is {info.get(key)}, but must be {wanted}: the app and its extension need the same.")


def build():
    app, icons, shared, broadcast = HERE / "App", HERE / "Icons", HERE / "Shared", HERE / "Broadcast"
    files, shared_files, ext_files = files_in(app), files_in(shared), files_in(broadcast)
    if app / "Info.plist" not in files:
        sys.exit("App/Info.plist is missing: nothing written.")
    if not any(p.suffix in SOURCES for p in files):
        sys.exit("No source files in App/: nothing written.")
    if ext_files and (broadcast / "Info.plist" not in ext_files or not any(p.suffix in SOURCES for p in ext_files)):
        sys.exit("Broadcast/ needs its Info.plist and a source file: nothing written.")
    for plist in [app / "Info.plist"] + ([broadcast / "Info.plist"] if ext_files else []):
        check_plist(plist)
    unknown = [p.name for p in files + shared_files + ext_files if p.suffix not in TYPES]
    if unknown:
        sys.exit(f"Do not know what to do with: {', '.join(unknown)}. Add the ending to TYPES.")
    # The big 1024 picture stays out of the app; the loose AppIcon files go to the root of the bundle.
    pngs = sorted(p for p in icons.glob("AppIcon*.png") if "@" in p.name)
    if len(pngs) < 4:
        sys.exit("Icons are missing: run Icons/render.py first.")

    objects = {}

    def add(key, isa, **fields):
        objects[oid(key)] = (isa, fields)
        return oid(key)

    def file_ref(path, base):
        extra = {"name": path.name} if path.parent != base else {}
        return add(f"file:{path.relative_to(HERE).as_posix()}", "PBXFileReference", lastKnownFileType=TYPES[path.suffix],
                   **extra, path=path.relative_to(base).as_posix(), sourceTree="<group>")

    def members(folder, listed, target):
        """The files of a folder: all references, and what of it the target compiles and copies."""
        refs, sources, resources, entitlements = [], [], [], None
        for p in listed:
            ref = file_ref(p, folder)
            refs.append(ref)
            if p.suffix == ".entitlements":
                entitlements = p.relative_to(HERE).as_posix()
            if p.suffix in SOURCES:
                sources.append(add(f"build:{target}:{ref}", "PBXBuildFile", fileRef=ref))
            elif p.suffix not in NOT_COPIED and p != folder / "Info.plist":
                resources.append(add(f"build:{target}:{ref}", "PBXBuildFile", fileRef=ref))
        return refs, sources, resources, entitlements

    app_refs, sources, resources, entitlements = members(app, files, NAME)
    shared_refs, more_sources, more_resources, _ = members(shared, shared_files, NAME)
    sources += more_sources
    resources += more_resources
    icon_refs = []
    for p in pngs:
        ref = file_ref(p, icons)
        icon_refs.append(ref)
        resources.append(add(f"build:{NAME}:{ref}", "PBXBuildFile", fileRef=ref))

    def frameworks(listed, always, target):
        """The frameworks that the code names, linked to the target; the weak ones may be missing on the iPhone."""
        code = "\n".join(p.read_text(encoding="utf-8") for p in listed if p.suffix in SOURCES | {".h"})
        used = {m for pair in re.findall(r"^\s*(?:#\s*(?:import|include)\s*<(\w+)/|@import\s+(\w+))", code, re.M) for m in pair if m}
        strange = sorted(used - KNOWN_FRAMEWORKS - NOT_FRAMEWORKS - {ENGINE})
        if strange:
            sys.exit(f"Unknown framework: {', '.join(strange)}. Add it to KNOWN_FRAMEWORKS (or NOT_FRAMEWORKS).")
        if target == EXT and used & (WEAK | {ENGINE}):
            sys.exit(f"{', '.join(sorted(used & (WEAK | {ENGINE})))} belongs in App/ only, not in Broadcast/ or Shared/.")
        refs, builds = [], []
        for fw in sorted((used | always) & KNOWN_FRAMEWORKS):
            refs.append(add(f"framework:{fw}", "PBXFileReference", lastKnownFileType="wrapper.framework", name=f"{fw}.framework",
                            path=f"System/Library/Frameworks/{fw}.framework", sourceTree="SDKROOT"))
            weak = {"settings": {"ATTRIBUTES": ["Weak"]}} if fw in WEAK else {}
            builds.append(add(f"build:{target}:{refs[-1]}", "PBXBuildFile", fileRef=refs[-1], **weak))
        return refs, builds

    replay = {"ReplayKit"} if ext_files else set()
    fw_refs, fw_builds = frameworks(files + shared_files, {"UIKit", "Foundation"} | replay, NAME)
    engine = add(f"framework:{ENGINE}", "PBXFileReference", lastKnownFileType="wrapper.xcframework", name=f"{ENGINE}.xcframework",
                 path=f"Frameworks/{ENGINE}.xcframework", sourceTree="SOURCE_ROOT")
    fw_refs.append(engine)
    fw_builds.append(add(f"build:{engine}", "PBXBuildFile", fileRef=engine))
    embedded = [add(f"embed:{engine}", "PBXBuildFile", fileRef=engine, settings={"ATTRIBUTES": ["CodeSignOnCopy", "RemoveHeadersOnCopy"]})]
    server = add(f"folder:{SERVER}", "PBXFileReference", lastKnownFileType="folder", path=SERVER, sourceTree="SOURCE_ROOT")
    resources.append(add(f"build:{server}", "PBXBuildFile", fileRef=server))

    product = add("product", "PBXFileReference", explicitFileType="wrapper.application", includeInIndex=0,
                  path=f"{NAME}.app", sourceTree="BUILT_PRODUCTS_DIR")
    products = [product]
    ext_groups, ext_phases = [], []
    if shared_refs:
        ext_groups.append(add("group:Shared", "PBXGroup", children=shared_refs, path="Shared", sourceTree="<group>"))
    if ext_files:
        ext_refs, ext_sources, ext_resources, ext_entitlements = members(broadcast, ext_files, EXT)
        ext_sources += members(shared, shared_files, EXT)[1]
        ext_fw_refs, ext_fw_builds = frameworks(ext_files + shared_files, {"Foundation"} | replay, EXT)
        fw_refs += [ref for ref in ext_fw_refs if ref not in fw_refs]
        ext_groups.append(add("group:Broadcast", "PBXGroup", children=ext_refs, path="Broadcast", sourceTree="<group>"))
        ext_product = add("product:ext", "PBXFileReference", explicitFileType="wrapper.app-extension", includeInIndex=0,
                          path=f"{EXT}.appex", sourceTree="BUILT_PRODUCTS_DIR")
        products.append(ext_product)
        ext_phases = [add(f"phase:{EXT}:{isa}", isa, buildActionMask=2147483647, files=listed, runOnlyForDeploymentPostprocessing=0)
                      for isa, listed in (("PBXSourcesBuildPhase", ext_sources), ("PBXFrameworksBuildPhase", ext_fw_builds),
                                          ("PBXResourcesBuildPhase", ext_resources))]
    groups = [add("group:App", "PBXGroup", children=app_refs, path="App", sourceTree="<group>"),
              *ext_groups,
              add("group:Icons", "PBXGroup", children=icon_refs, path="Icons", sourceTree="<group>"),
              add("group:Frameworks", "PBXGroup", children=fw_refs, name="Frameworks", sourceTree="<group>"),
              add("group:Products", "PBXGroup", children=products, name="Products", sourceTree="<group>")]
    main = add("group:main", "PBXGroup", children=groups[:-2] + [server] + groups[-2:], sourceTree="<group>")

    phases = [add(f"phase:{isa}", isa, buildActionMask=2147483647, files=listed, runOnlyForDeploymentPostprocessing=0)
              for isa, listed in (("PBXSourcesBuildPhase", sources), ("PBXFrameworksBuildPhase", fw_builds),
                                   ("PBXResourcesBuildPhase", resources))]
    phases.append(add("phase:embed", "PBXCopyFilesBuildPhase", buildActionMask=2147483647, dstPath="", dstSubfolderSpec=10,  # 10 = Frameworks
                      files=embedded, name="Embed Frameworks", runOnlyForDeploymentPostprocessing=0))
    if ext_files:
        ext_embedded = [add(f"embed:{ext_product}", "PBXBuildFile", fileRef=ext_product, settings={"ATTRIBUTES": ["CodeSignOnCopy", "RemoveHeadersOnCopy"]})]
        phases.append(add("phase:embed:ext", "PBXCopyFilesBuildPhase", buildActionMask=2147483647, dstPath="", dstSubfolderSpec=13,  # 13 = PlugIns
                          files=ext_embedded, name="Embed Foundation Extensions", runOnlyForDeploymentPostprocessing=0))

    common = {
        "ALWAYS_SEARCH_USER_PATHS": "NO", "ARCHS": "arm64", "CLANG_ENABLE_MODULES": "YES", "CLANG_ENABLE_OBJC_ARC": "YES",
        "CLANG_ENABLE_OBJC_WEAK": "YES", "CLANG_WARN_OBJC_ROOT_CLASS": "YES_ERROR", "CLANG_WARN_UNGUARDED_AVAILABILITY": "YES",
        "COMPRESS_PNG_FILES": "NO", "COPY_PHASE_STRIP": "NO", "DEBUG_INFORMATION_FORMAT": "dwarf", "ENABLE_BITCODE": "NO",
        "ENABLE_DEBUG_DYLIB": "NO", "ENABLE_USER_SCRIPT_SANDBOXING": "YES", "GCC_C_LANGUAGE_STANDARD": "gnu17",
        "GCC_NO_COMMON_BLOCKS": "YES", "GCC_WARN_ABOUT_RETURN_TYPE": "YES_ERROR", "GCC_WARN_UNDECLARED_SELECTOR": "YES",
        "RS_APP_GROUP": f"group.{APP_ID}",  # the folder that the app and its extension share; the .entitlements files name it
        "IPHONEOS_DEPLOYMENT_TARGET": MIN_IOS, "SDKROOT": "iphoneos", "STRIP_PNG_TEXT": "NO",
    }
    if shared_refs:
        common["USER_HEADER_SEARCH_PATHS"] = ["$(SRCROOT)/Shared", "$(SRCROOT)/App"]  # Shared/ and Broadcast/ use App/RSLog.h
    debug = {**common, "ENABLE_TESTABILITY": "YES", "GCC_OPTIMIZATION_LEVEL": "0", "ONLY_ACTIVE_ARCH": "YES",
             "GCC_PREPROCESSOR_DEFINITIONS": ["DEBUG=1", "$(inherited)"]}
    release = {**common, "ENABLE_NS_ASSERTIONS": "NO", "GCC_OPTIMIZATION_LEVEL": "s", "ONLY_ACTIVE_ARCH": "NO", "VALIDATE_PRODUCT": "YES"}
    # The installer fills in the team; nothing personal is stored here. The app's id follows from the team.
    both = {
        "CODE_SIGN_IDENTITY": "Apple Development", "CODE_SIGN_STYLE": "Automatic", "CURRENT_PROJECT_VERSION": BUILD,
        "DEVELOPMENT_TEAM": "", "GENERATE_INFOPLIST_FILE": "NO", "MARKETING_VERSION": VERSION, "PRODUCT_NAME": "$(TARGET_NAME)",
        "SUPPORTED_PLATFORMS": "iphoneos iphonesimulator", "SUPPORTS_MACCATALYST": "NO",
        "SUPPORTS_MAC_DESIGNED_FOR_IPHONE_IPAD": "NO", "TARGETED_DEVICE_FAMILY": "1,2",
    }
    target = {**both, "INFOPLIST_FILE": "App/Info.plist", "PRODUCT_BUNDLE_IDENTIFIER": APP_ID,
              "LD_RUNPATH_SEARCH_PATHS": ["$(inherited)", "@executable_path/Frameworks"]}
    ext_target = {**both, "INFOPLIST_FILE": "Broadcast/Info.plist", "PRODUCT_BUNDLE_IDENTIFIER": f"{APP_ID}.broadcast",
                  "APPLICATION_EXTENSION_API_ONLY": "YES", "SKIP_INSTALL": "YES",
                  "LD_RUNPATH_SEARCH_PATHS": ["$(inherited)", "@executable_path/Frameworks", "@executable_path/../../Frameworks"]}
    if ext_files and bool(entitlements) != bool(ext_entitlements):
        sys.exit("App/ and Broadcast/ must both have an .entitlements file, or neither: they share one App Group.")
    if entitlements:
        target["CODE_SIGN_ENTITLEMENTS"] = entitlements

    def configs(owner, settings):
        ids = [add(f"config:{owner}:{n}", "XCBuildConfiguration", buildSettings=dict(sorted(s.items())), name=n) for n, s in settings]
        return add(f"configs:{owner}", "XCConfigurationList", buildConfigurations=ids,
                   defaultConfigurationIsVisible=0, defaultConfigurationName="Release")

    targets, dependencies = [], []
    if ext_files:
        if ext_entitlements:
            ext_target["CODE_SIGN_ENTITLEMENTS"] = ext_entitlements
        ext_id = add("target:ext", "PBXNativeTarget", buildConfigurationList=configs(EXT, [("Debug", ext_target), ("Release", ext_target)]),
                     buildPhases=ext_phases, buildRules=[], dependencies=[], name=EXT, productName=EXT, productReference=ext_product,
                     productType="com.apple.product-type.app-extension")
        targets.append(ext_id)
        proxy = add("proxy:ext", "PBXContainerItemProxy", containerPortal=oid("project"), proxyType=1, remoteGlobalIDString=ext_id, remoteInfo=EXT)
        dependencies.append(add("dependency:ext", "PBXTargetDependency", target=ext_id, targetProxy=proxy))
    app_target = add("target", "PBXNativeTarget", buildConfigurationList=configs("target", [("Debug", target), ("Release", target)]),
                     buildPhases=phases, buildRules=[], dependencies=dependencies, name=NAME, productName=NAME, productReference=product,
                     productType="com.apple.product-type.application")
    targets.insert(0, app_target)
    project = add("project", "PBXProject", attributes={"BuildIndependentTargetsInParallel": 1, "LastUpgradeCheck": 2600,
                                                       "TargetAttributes": {t: {"CreatedOnToolsVersion": "15.0"} for t in targets}},
                  buildConfigurationList=configs("project", [("Debug", debug), ("Release", release)]),
                  compatibilityVersion="Xcode 14.0", developmentRegion="en", hasScannedForEncodings=0, knownRegions=["en", "Base"],
                  mainGroup=main, productRefGroup=oid("group:Products"), projectDirPath="", projectRoot="", targets=targets)

    def note(key):
        """A comment behind weak frameworks: the installer finds the line by it when the SDK is older than the framework."""
        ref = objects[objects[key][1]["fileRef"]][1] if key in objects and objects[key][0] == "PBXBuildFile" else {}
        return f" /* {ref['name']} in Frameworks */" if ref.get("name", "").removesuffix(".framework") in WEAK else ""

    out = ["// !$*UTF8*$!", "{", "\tarchiveVersion = 1;", "\tclasses = {", "\t};", "\tobjectVersion = 56;", "\tobjects = {"]
    for isa in sorted({isa for isa, _ in objects.values()}):
        out.append(f"\n/* Begin {isa} section */")
        for key, (kind, fields) in sorted(objects.items()):
            if kind != isa:
                continue
            out.append(f"\t\t{key} = {{")
            out.append(f"\t\t\tisa = {isa};")
            for k, v in fields.items():
                if k == "buildSettings":
                    out.append(f"\t\t\t{k} = {{")
                    out += [f"\t\t\t\t{q(a)} = {q(b)};" for a, b in v.items()]
                    out.append("\t\t\t};")
                elif isinstance(v, list):
                    out.append(f"\t\t\t{k} = (")
                    out += [f"\t\t\t\t{q(i)}{note(i)}," for i in v]
                    out.append("\t\t\t);")
                else:
                    out.append(f"\t\t\t{k} = {q(v)};")
            out.append("\t\t};")
        out.append(f"/* End {isa} section */")
    out += ["\t};", f"\trootObject = {project};", "}", ""]

    def buildable(key, name, product_name):
        return (f'<BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{key}" '
                f'BuildableName="{product_name}" BlueprintName="{name}" ReferencedContainer="container:{NAME}.xcodeproj"/>')

    ref = buildable(app_target, NAME, f"{NAME}.app")
    entries = "".join(f'''
      <BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES">
        {r}
      </BuildActionEntry>''' for r in [ref] + ([buildable(ext_id, EXT, f"{EXT}.appex")] if ext_files else []))
    runnable = f'<BuildableProductRunnable runnableDebuggingMode="0">{ref}</BuildableProductRunnable>'
    lldb = ('selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" '
            'selectedLauncherIdentifier="Xcode.DebuggerFoundation.Launcher.LLDB"')
    scheme = f'''<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion="2600" version="1.7">
  <BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES">
    <BuildActionEntries>{entries}
    </BuildActionEntries>
  </BuildAction>
  <TestAction buildConfiguration="Debug" {lldb} shouldUseLaunchSchemeArgsEnv="YES"/>
  <LaunchAction buildConfiguration="Release" {lldb} launchStyle="0" useCustomWorkingDirectory="NO" ignoresPersistentStateOnLaunch="NO" debugDocumentVersioning="YES" debugServiceExtension="internal" allowLocationSimulation="YES">
    {runnable}
  </LaunchAction>
  <ProfileAction buildConfiguration="Release" shouldUseLaunchSchemeArgsEnv="YES" savedToolIdentifier="" useCustomWorkingDirectory="NO" debugDocumentVersioning="YES">
    {runnable}
  </ProfileAction>
  <AnalyzeAction buildConfiguration="Debug"/>
  <ArchiveAction buildConfiguration="Release" revealArchiveInOrganizer="YES"/>
</Scheme>
'''
    workspace = '<?xml version="1.0" encoding="UTF-8"?>\n<Workspace version="1.0">\n  <FileRef location="self:"/>\n</Workspace>\n'
    for path, text in ((PROJ / "project.pbxproj", "\n".join(out)),
                       (PROJ / "xcshareddata" / "xcschemes" / f"{NAME}.xcscheme", scheme),
                       (PROJ / "project.xcworkspace" / "contents.xcworkspacedata", workspace)):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    print(f"{PROJ.name}: {len(sources)} sources, {len(resources)} resources, {len(fw_refs)} frameworks"
          + (f", entitlements {entitlements}" if entitlements else "")
          + (f"; {EXT}: {len(ext_sources)} sources, {len(ext_fw_builds)} frameworks" if ext_files else "; no Broadcast/, so without its extension"))


if __name__ == "__main__":
    build()
