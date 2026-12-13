fn main() {
    let dir = std::path::Path::new("falcon512-c");
    let files = [
        "codec.c", "common.c", "fft.c", "fpr.c", "keygen.c", "rng.c", "sign.c", "vrfy.c",
        "fips202.c", "lifeboat_falcon.c",
    ];
    let mut b = cc::Build::new();
    b.include(dir).warnings(false);
    for f in files {
        b.file(dir.join(f));
        println!("cargo:rerun-if-changed=falcon512-c/{f}");
    }
    b.compile("lifeboat_falcon512");
}
