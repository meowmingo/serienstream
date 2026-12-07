# SerienStream patch notes

Versions are the manifest version that Seanime shows.

## 1.1.6 (7 Dec 2026)
- Shows listed on the site under another name (a German or Western title)
  are now found, using the other names AniList knows.
- Movies, OVAs and specials the site doesn't have show as not found instead
  of opening the series or a different film.
- Filme entries are read more reliably, including entries without a German
  title.
- Shows with many seasons load faster.

## 1.1.4 (6 Dec 2026)
- Shows split into many seasons now load every episode, not just season 1;
  still-running shows load everything the site has.
- Auto match tells remakes apart from the original, finds shows with very
  short or unusual names, and no longer falls back to unrelated shows.
- When the site rate limits, the extension waits briefly and tries again;
  pages are reused for a few minutes, so fewer requests are made.

## 1.1.3 (6 Dec 2026)
- Filme tab entries named with [Bonus], [Recap], [Episode N], [Ep1],
  [Season N], [S2], (S02), [Compilation Movie], [ONA] or misspellings such
  as [Spcecial] now load and match the right season.

## 1.1.2 (6 Dec 2026)
- Description fixed, and these notes added to the manifest so Seanime shows
  them in the extension's details.
- The header of provider.ts also describes films that are episodes of a
  season (see 1.1.1).

## 1.1.1 (6 Dec 2026)
- Films that a show lists as the episodes of a season, rather than in the
  Filme tab, now open only their own episode instead of the whole season
  (e.g. "Chapter 3" opens episode 3).
- The episode is picked by the film's title, or by its "Chapter N" number as
  the N-th episode in page order. Only seasons whose rows are mostly tagged
  as films are used, so seasons of normal episodes are not affected.
- If a film still shows the whole season, remove its manual match and empty
  the stream cache once.

## 1.1.0 (4 Dec 2026)
- "x2" / "×2" counts as season 2.
- When one site season holds several AniList entries, each entry opens only
  its own episodes, renumbered from 1. Where the entry starts comes from
  ani.zip.
- Search retries also try the title without its last word, and its first
  word alone.
- Tidier code with no change in behaviour.

## 1.0.0 (4 Dec 2026)
- First version for serienstream.to.
- Series seasons are matched by season markers in the title, by a bare
  trailing number when the show has that season, or by episode count.
- Movies, OVAs, specials and ONAs are matched against the Filme tab by
  title, ani.zip episode titles, season and kind tags and episode count,
  including runs of several entries that Seanime bundles into one media.
- Manual match lists seasons and Filme entries with English titles.
- A clear log message when the internet provider blocks the site (the CUII
  copyright block page). Setting a DNS-over-HTTPS resolver in Seanime's
  config.toml (`dohurl`) gets around that block.
- Hosters: VOE and Vidmoly, with the German dub or the subtitled version.
