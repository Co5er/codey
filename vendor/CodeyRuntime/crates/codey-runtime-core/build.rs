use std::fs::File;
use std::io::{self, BufReader, Cursor, Read};
use std::path::PathBuf;

use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    const MARKETPLACE: &str = "../../assets/plugin-marketplaces/openai-curated-remote.zip";
    println!("cargo:rerun-if-changed={MARKETPLACE}");
    let mut source = ZipArchive::new(BufReader::new(File::open(MARKETPLACE)?))?;
    let mut stored = ZipWriter::new(Cursor::new(Vec::new()));
    for index in 0..source.len() {
        let mut entry = source.by_index(index)?;
        let mut options =
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        if let Some(mode) = entry.unix_mode() {
            options = options.unix_permissions(mode);
        }
        if let Some(modified) = entry.last_modified() {
            options = options.last_modified_time(modified);
        }
        if entry.is_dir() {
            stored.add_directory(entry.name(), options)?;
        } else if entry.is_symlink() {
            let mut target = String::new();
            entry.read_to_string(&mut target)?;
            stored.add_symlink(entry.name(), target, options)?;
        } else {
            stored.start_file(entry.name(), options)?;
            io::copy(&mut entry, &mut stored)?;
        }
    }
    let mut archive = stored.finish()?;
    archive.set_position(0);
    let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    let output = File::create(out_dir.join("openai-curated-remote.zip.zst"))?;
    let level = if std::env::var("PROFILE").as_deref() == Ok("release") {
        19
    } else {
        3
    };
    let mut encoder = zstd::stream::Encoder::new(output, level)?;
    encoder.include_contentsize(true)?;
    encoder.set_pledged_src_size(Some(archive.get_ref().len() as u64))?;
    io::copy(&mut archive, &mut encoder)?;
    encoder.finish()?;
    Ok(())
}
