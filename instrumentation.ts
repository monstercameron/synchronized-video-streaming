export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // Index the media folder as the server starts, so the first room already has its videos, then start retention sweeps.
  const [{ scanLibrary }, { startMediaRetentionSweeper }] = await Promise.all([
    import("./app/media-library"),
    import("./app/media-retention"),
  ]);
  scanLibrary()
    .then(result => {
      console.log(`Media library: ${result.total} video(s), ${result.added} new, ${result.errors.length} problem(s)`);
      startMediaRetentionSweeper();
    })
    .catch(error => console.error("Media library scan failed", error));
}
