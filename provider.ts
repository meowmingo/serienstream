/// <reference path="./online-streaming-provider.d.ts" />
/// <reference path="./core.d.ts" />

/**
 * SerienStream (serienstream.to) online streaming provider for Seanime.
 *
 * Site layout:
 *   /serie/<slug>                       show page with the season tabs
 *   /serie/<slug>/staffel-N             season N (episodes restart at 1)
 *   /serie/<slug>/staffel-0             the "Filme" tab: movies, OVAs, specials
 *   /serie/<slug>/staffel-N/episode-M   episode page with the hoster buttons
 *
 * A search result id carries what findEpisodes needs, separated by "|":
 *   <slug>                    season 1
 *   <slug>|season:N           season N
 *   <slug>|season:N|eps:A-B   episodes A..B of season N, played as 1..(B-A+1)
 *   <slug>|movie:K            Filme entry K
 *   <slug>|movie:K-L          Filme entries K..L, played as episodes 1..N
 *   <slug>|movie              (old ids) the whole Filme tab
 *   ... plus "|dub" for the German dub.
 *
 * How matching works:
 *   Series   the season marker in any title ("II", "2nd Season", "x2", ...), else
 *            the season whose episode count equals the media's, else season 1.
 *            When one SerienStream season holds several AniList entries (parts),
 *            ani.zip tells where the entry starts inside it.
 *   Films    every Filme entry and run of consecutive entries is scored against
 *            the media (titles, ani.zip episode titles, season tag, kind tag,
 *            episode count) and the best one is returned first, carrying the
 *            exact title Seanime searched with so Seanime picks it. A single
 *            film that a show lists as one episode of a season of films (the
 *            Garden of Sinners chapters) opens just that episode, picked by
 *            title or by its "Chapter N" number.
 */

/** A show as the site's search returns it: its name and "/<section>/<slug>". */
type Show = { name: string; url: string };

/** TVDB season/episode and absolute number of a media's first episode (ani.zip). */
type SeasonStart = { season: number; episode: number; absolute: number };

/** Episodes from..to of one of a show's seasons. */
type SeasonPart = { season: number; from: number; to: number };

/** A hoster button of an episode page. */
type HosterButton = { path: string; host: string; label: string };

/** One row of a show's Filme tab: original title, German title, kind tag, season tag. */
type FilmRow = { title: string; alt: string; tag: string; season: number };

/** A Filme entry: its number on the tab plus its row. */
type Film = FilmRow & { number: number };

/** A run of consecutive Filme entries and how well it fits the media. */
type FilmUnit = { films: Film[]; score: number; evidence: boolean; why: string };

/** One possible answer for a film-like media, before ranking. */
type FilmCandidate = {
  score: number;
  evidence: boolean; // backed by a title, episode title or season match (not a guess)
  film: boolean; // a Filme entry (true) or a show page of its own (false)
  slug: string;
  why: string;
  named?: boolean; // the picked Filme entries have names of their own
  soleMovie?: boolean; // the pick is the show's only Filme entry tagged [Movie]
  build: (title: string) => SearchResult;
};

class Provider {
  // ------------------------------------------------------------ site settings
  site: string = "serienstream"; // prefix of the log lines
  base: string = "https://serienstream.to";
  section: string = "serie"; // shows live at /<section>/<slug>

  userAgent: string =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

  // Looking inside a show (seasons, Filme tab) costs extra requests, so only
  // the first few shows of a search get that.
  manualLookupLimit: number = 5; // manual search: list seasons and films
  autoLookupLimit: number = 3; // series: check episode counts
  filmLookupLimit: number = 4; // movies/OVAs: score the Filme entries
  maxFilms: number = 40; // Filme entries read per show

  // ani.zip episode titles per AniList id.
  episodeTitleCache: { [id: string]: string[][] } = {};

  // Pages read recently (fetchText), for pageCacheMs.
  pageCache: { [url: string]: { at: number; text: string } } = {};
  pageCacheMs: number = 10 * 60 * 1000;
  suggestCache: { [term: string]: { at: number; shows: Show[] } } = {};
  otherNameCache: { [id: string]: string[] } = {};

  // Raw ani.zip answers per AniList id (null if unavailable).
  aniZipCache: { [id: string]: any } = {};

  // Whether the "site is blocked" message was logged already.
  blockLogged: boolean = false;

  // The <script type="application/json"> block holding VOE's packed stream data.
  voePayloadRe: RegExp = /<script\b[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i;

  getSettings(): Settings {
    return {
      episodeServers: ["VOE", "VidMoly", "Filemoon", "Doodstream"],
      supportsDub: true,
    };
  }

  // ==================================================================== search

  async search(query: SearchOptions): Promise<SearchResult[]> {
    const results = this.labelUnits(await this.searchOnce(query), (query as any).media);
    // Nothing found under the names Seanime sends: SerienStream may list the show
    // under another one (a German or Western title, e.g. "Mila Superstar" for
    // Attack No.1). AniList knows those as synonyms; try them once.
    const media: any = (query as any).media;
    if (results.length > 0 || !media || !media.id) return results;
    const extra = await this.otherNames(media);
    if (extra.length === 0) return results;
    console.log(this.site + " search: nothing found, trying the other names AniList has: " + JSON.stringify(extra));
    const more = Object.assign({}, media, { synonyms: (media.synonyms || []).concat(extra) });
    return this.labelUnits(await this.searchOnce(Object.assign({}, query, { media: more }) as SearchOptions), media);
  }

  /**
   * Seanime keeps the result whose title is closest to the media's. A season,
   * an episode range or a Filme entry picked for this media carries the
   * media's own title, so a show with a similar name ("Attack on Titan:
   * Junior High") can't win over it. Whole shows keep their names.
   */
  labelUnits(results: SearchResult[], media: any): SearchResult[] {
    if (!media || !media.id || results.length < 2) return results;
    const title = String(media.englishTitle || media.romajiTitle || "");
    if (!title) return results;
    const units = results.filter((r: SearchResult) => r.id.split("|").slice(1).filter((p: string) => p !== "dub").length > 0);
    if (units.length !== 1) return results;
    return results.map((r: SearchResult) => (r === units[0] ? Object.assign({}, r, { title }) : r));
  }

  /** The media's other Latin-script names on AniList (synonyms), cached per id. */
  async otherNames(media: any): Promise<string[]> {
    const id = String(media.id);
    if (id in this.otherNameCache) return this.otherNameCache[id];
    let names: string[] = [];
    try {
      const res = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({ query: `{Media(id:${parseInt(id, 10)}){synonyms}}` }),
      });
      const data = JSON.parse(await res.text());
      const known = [media.romajiTitle, media.englishTitle].concat(media.synonyms || []).map((t: any) => String(t || "").toLowerCase());
      const list: any[] = (data && data.data && data.data.Media && data.data.Media.synonyms) || [];
      const ownSeason = this.firstSeason([media.romajiTitle, media.englishTitle].filter(Boolean));
      for (const raw of list) {
        const name = String(raw || "").trim();
        if (!name || name.length > 80 || !/[a-z]/i.test(name) || /[^\u0000-\u024f\u2000-\u206f\u2600-\u27bf\s]/.test(name)) continue;
        if (known.indexOf(name.toLowerCase()) !== -1 || names.indexOf(name) !== -1) continue;
        // "Ranma ½: The Movie 2" would read as a season: a numbered name only
        // counts if the number is the media's own season ("Heibai Wushuang 2").
        // (For a series the number is its season: "Kaiji 2", "Grappler Baki TV 2".)
        const numbered = this.firstSeason([name]);
        const film = ["MOVIE", "OVA", "SPECIAL"].indexOf(String(media.format || "").toUpperCase()) !== -1;
        if (film && numbered > 0 && numbered !== ownSeason) continue;
        names.push(name);
        if (names.length >= 6) break;
      }
    } catch (e) {
      names = [];
    }
    this.otherNameCache[id] = names;
    return names;
  }

  async searchOnce(query: SearchOptions): Promise<SearchResult[]> {
    // A manual search sends an empty media object (id 0): treat it as none.
    const given: any = (query as any).media;
    const media: any = given && given.id ? given : null;
    const dub = !!query.dub;

    // Every title of the media: a season marker is often in only one of them.
    const titles = this.collectTitles(query.query, media);
    // A bare trailing number ("... wo! 2") only counts when matching automatically
    // (a typed "konosuba 2" still lists every season), and is checked against
    // the seasons SerienStream has.
    const markedSeason = this.firstSeason(titles, false);
    const season = markedSeason || (media ? this.firstSeason(titles) : 0);
    const bareSeason = !markedSeason && season > 0;

    // Movies, OVAs and specials live on the Filme tab. An ONA can be a Filme
    // entry or a normal series.
    const format = media && media.format ? String(media.format).toUpperCase() : "";
    const filmFormat =
      format === "MOVIE" || format === "OVA" || format === "SPECIAL" || (!format && /\bmovie\b/i.test(query.query));
    const maybeFilm = filmFormat || format === "ONA";

    const term = this.searchTerm(query.query, maybeFilm);

    console.log(this.site + " search: titles seen=" + JSON.stringify(titles));
    console.log(
      this.site + " search: query=" + JSON.stringify(query.query) + " -> term=" + JSON.stringify(term) +
        ", detected season=" + (season || "none") + ", format=" + (format || "?") +
        ", episodes=" + ((media && media.episodeCount) || "?") + ", dub=" + dub
    );

    // Seanime searches once with the romaji and once with the English title,
    // merges the results and keeps the closest title (the romaji one on a tie).
    // SerienStream may find different shows for each, so when matching
    // automatically search with every title: both searches see the same shows.
    const shows = media ? await this.findShowsForTitles(titles, maybeFilm) : await this.findShows(term);
    const found = media ? await this.dropNewerShows(shows, media) : shows;
    const single = (item: Show) => this.makeResult(item, dub, season ? { season } : {});

    // Manual search: no media and no season marker, so list every season and
    // every Filme entry of the first few shows to pick from.
    if (!season && !media) {
      return this.expandShows(found, this.manualLookupLimit, single, (item, slug) =>
        this.manualEntries(item, slug, dub, single)
      );
    }

    if (media && maybeFilm) {
      const ranked = await this.matchFilms(found, media, titles, season, format, filmFormat, dub, query.query);
      if (ranked.length > 0) return ranked;
      // A special that is one of the series' own episodes ("THE FINAL
      // CHAPTERS Special 2" = staffel-4 episode 30 on Attack on Titan).
      if ((format === "SPECIAL" || format === "OVA") && (Number(media.episodeCount) || 1) <= 1) {
        const inSeries = await this.specialInSeasons(found, titles, dub);
        if (inSeries) return [inSeries];
      }
      // An ONA that fits no Filme entry is a normal series: fall through.
    }

    let results = await this.seasonResults(found, media, season, dub, single, bareSeason);
    if (media && season && !filmFormat) results = await this.otherSeasonIfFits(results, titles, season, Number(media.episodeCount) || 0, media);
    // A movie, OVA or special that no Filme entry fits is only a show's
    // season if the episode count agrees (a movie with its own page); the
    // whole TV series is never the answer for a film SerienStream doesn't have.
    if (media && filmFormat) {
      // Only shows whose name fits too: a one-episode show of another name is no answer.
      const named = results.filter((r: SearchResult) => {
        const words = this.titleWords(this.bareName(r.title));
        const within = titles.some((t: string) => {
          const own = this.titleWords(t);
          return own.length > 0 && own.every((w: string) => words.indexOf(w) !== -1);
        });
        return within || this.nameFit(this.bareName(r.title), titles) >= 0.5 || this.sameName(r.title, titles);
      });
      return this.keepFittingSeasons(named, Number(media.episodeCount) || 1, String(media.format).toUpperCase() === "MOVIE");
    }
    return results;
  }

  /** The results whose episode count is the media's (10% slack); season spans count as fitting. */
  async keepFittingSeasons(results: SearchResult[], total: number, movie: boolean = false): Promise<SearchResult[]> {
    const kept: SearchResult[] = [];
    for (const result of results) {
      const id = this.parseId(result.id);
      if (id.seasons.length === 2 || id.movies.length > 0 || id.episodes.length === 2) {
        kept.push(result);
        continue;
      }
      const count = await this.episodeCount(id.slug, id.season);
      // A movie that AniList counts in parts (5 Centimeters per Second: 3) is one episode on its page.
      if (count > 0 && (Math.abs(count - total) <= Math.max(0, Math.round(total * 0.1)) || (movie && count === 1))) kept.push(result);
    }
    if (kept.length < results.length) {
      console.log(this.site + " search: left out " + (results.length - kept.length) + " show(s) whose episode count doesn't fit this film (" + total + ")");
    }
    return kept;
  }

  /**
   * Series: the marked season, else the season with the media's episode count,
   * else season 1. If one SerienStream season holds this entry and more (AniList
   * splits it into parts: Durarara!!x2 Shou/Ten/Ketsu = staffel-2 episodes
   * 1-12/13-24/25-36), only this entry's episodes are used.
   */
  async seasonResults(
    shows: Show[],
    media: any,
    season: number,
    dub: boolean,
    single: (item: Show) => SearchResult,
    bareSeason: boolean = false
  ): Promise<SearchResult[]> {
    const episodeTotal = media && media.episodeCount ? Number(media.episodeCount) : 0;
    const start = media && episodeTotal > 0 ? await this.seasonStart(media) : null;

    // How one show is matched when no part of a season applies.
    let plain: ((item: Show, slug: string) => Promise<SearchResult[]>) | null = null;
    if (bareSeason) {
      // The number may belong to the name: use it only where the season exists.
      plain = async (item: Show, slug: string) => {
        if ((await this.seasonNumbers(slug)).indexOf(season) !== -1) return [single(item)];
        const chosen = episodeTotal > 1 ? await this.seasonByEpisodeCount(slug, episodeTotal) : 0;
        const using = chosen > 1 ? "staffel-" + chosen : "season 1";
        console.log(this.site + " search: " + slug + " has no staffel-" + season + ", using " + using);
        return [this.makeResult(item, dub, chosen > 1 ? { season: chosen } : {})];
      };
    } else if (!season && episodeTotal > 1) {
      plain = async (item: Show, slug: string) => {
        const chosen = await this.seasonByEpisodeCount(slug, episodeTotal);
        if (chosen > 1) return [this.makeResult(item, dub, { season: chosen })];
        const span = await this.seasonSpan(slug, 1, episodeTotal);
        return [span ? this.makeResult(item, dub, { seasons: span }) : single(item)];
      };
    } else if (!season && episodeTotal <= 0 && this.isLongRunner(media)) {
      // Still airing for years with no episode count (One Piece, Detective
      // Conan, Shin-chan): AniList's one entry is every season of the show.
      plain = async (item: Show, slug: string) => {
        const seasons = (await this.seasonNumbers(slug)).filter((n: number) => n > 0);
        const last = seasons.length ? seasons[seasons.length - 1] : 0;
        const whole = seasons.length >= 2 && seasons[0] === 1 && last - 1 < 40;
        if (whole) console.log(this.site + " search: " + slug + " is still running: using staffel-1 to " + last);
        return [whole ? this.makeResult(item, dub, { seasons: [1, last] }) : single(item)];
      };
    } else if (!season && episodeTotal <= 0 && media) {
      // Still running with no episode count yet (One Piece, Shin-chan, Detective
      // Conan): if the media starts at the show's first episode, it is every season.
      plain = async (item: Show, slug: string) => {
        const span = await this.runningSpan(slug, media);
        return [span ? this.makeResult(item, dub, { seasons: span }) : single(item)];
      };
    } else if (season && episodeTotal > 1) {
      // A marked season that SerienStream splits further ("Season 2" = staffel-2 + staffel-3).
      plain = async (item: Show, slug: string) => {
        if ((await this.seasonNumbers(slug)).indexOf(season) === -1) {
          // The site has no such season: the one with the media's episode count, else season 1.
          const chosen = await this.seasonByEpisodeCount(slug, episodeTotal);
          console.log(this.site + " search: " + slug + " has no staffel-" + season + ", using " + (chosen ? "staffel-" + chosen : "season 1"));
          return [this.makeResult(item, dub, chosen ? { season: chosen } : {})];
        }
        const span = await this.seasonSpan(slug, season, episodeTotal);
        return [span ? this.makeResult(item, dub, { seasons: span }) : single(item)];
      };
    }

    if (!start && !plain) return shows.map(single);
    return this.expandShows(shows, this.autoLookupLimit, single, async (item: Show, slug: string) => {
      if (start) {
        const part = await this.partOfSeason(slug, start, season, episodeTotal);
        if (part) return [this.makeResult(item, dub, { season: part.season, episodes: [part.from, part.to] })];
      }
      return plain ? plain(item, slug) : [single(item)];
    });
  }

  // ============================================================ series seasons

  /**
   * Where the media sits inside one of the show's seasons, if that season has
   * more episodes than the media: from ani.zip's TVDB season/episode of the
   * media's first episode, else from its overall (absolute) episode number
   * counted through the show's seasons. null if neither fits.
   */
  async partOfSeason(
    slug: string,
    start: SeasonStart,
    season: number,
    total: number
  ): Promise<SeasonPart | null> {
    const seasons = (await this.seasonNumbers(slug)).filter((n: number) => n > 0);
    // A season the site doesn't have ("Season 2", where staffel-1 holds both
    // seasons, as for Aldnoah.Zero) says nothing about where the media is.
    if (season && seasons.indexOf(season) === -1) season = 0;
    const counts: { [n: number]: number } = {};
    const countOf = async (n: number) => (n in counts ? counts[n] : (counts[n] = await this.episodeCount(slug, n)));
    // The season exists (and is the marked one, if any) and has room for the
    // media's episodes starting at `from`, with episodes to spare.
    const fits = async (s: number, from: number) => {
      if (seasons.indexOf(s) === -1 || (season && s !== season) || from < 1) return false;
      const count = await countOf(s);
      return count > total && from + total - 1 <= count;
    };

    let found: { season: number; from: number } | null = null;
    if (start.season > 0 && start.episode > 0 && (await fits(start.season, start.episode))) {
      found = { season: start.season, from: start.episode };
    } else if (start.absolute > 0) {
      let before = 0;
      for (const s of seasons.slice(0, 10)) {
        const count = await countOf(s);
        if (start.absolute <= before + count) {
          if (await fits(s, start.absolute - before)) found = { season: s, from: start.absolute - before };
          break;
        }
        before += count;
      }
    }
    if (!found) return null;

    const part = { season: found.season, from: found.from, to: found.from + total - 1 };
    console.log(
      this.site + " search: " + slug + " staffel-" + part.season + " has " + counts[part.season] +
        " episodes; this media is episodes " + part.from + "-" + part.to
    );
    return part;
  }

  /** The SerienStream season whose episode count equals `total` (0 if none). */
  async seasonByEpisodeCount(slug: string, total: number): Promise<number> {
    const seasons = (await this.seasonNumbers(slug)).filter((n: number) => n > 0);
    if (seasons.length < 2) return 0;

    for (const n of seasons) {
      const count = await this.episodeCount(slug, n);
      console.log(this.site + " search: " + slug + " staffel-" + n + " has " + count + " episodes (media has " + total + ")");
      if (count === total) return n;
    }
    return 0;
  }

  /** A media that has been airing for three years or more and is still going. */
  isLongRunner(media: any): boolean {
    if (!media || String(media.status || "").toUpperCase() !== "RELEASING") return false;
    const year = media.startDate && Number(media.startDate.year);
    return !!year && year <= new Date().getFullYear() - 3;
  }

  /**
   * [1, last] for a running media without an episode count that begins at the
   * show's very first episode (ani.zip: S1E1 or absolute episode 1) on a show
   * with several seasons in a row. null otherwise.
   */
  async runningSpan(slug: string, media: any): Promise<number[] | null> {
    const start = await this.seasonStart(media);
    if (!start) return null;
    const first = (start.season === 1 && start.episode === 1) || (start.season <= 1 && start.absolute === 1);
    if (!first) return null;
    const seasons = (await this.seasonNumbers(slug)).filter((n: number) => n > 0);
    if (seasons.length < 2 || seasons[0] !== 1) return null;
    let last = 1;
    for (const n of seasons) if (n === last + 1) last = n;
    if (last < 2) return null;
    console.log(this.site + " search: " + slug + " is still running from episode 1: using staffel-1 to " + last);
    return [1, last];
  }

  /**
   * [first, last] when AniList's one entry is several SerienStream seasons in a
   * row (Naruto: 220 episodes = staffel-1 to staffel-5): the seasons from
   * `first` on whose episodes add up to the media's count (for 100+ episodes,
   * up to 2% may be missing or extra). null if `first` alone fits, or nothing adds up.
   */
  async seasonSpan(slug: string, first: number, total: number): Promise<number[] | null> {
    const seasons = (await this.seasonNumbers(slug)).filter((n: number) => n >= first);
    if (seasons.length < 2 || seasons[0] !== first) return null;
    // Exact for shorter shows; long ones may miss a few episodes (2%).
    const slack = total >= 100 ? Math.round(total * 0.02) : 0;
    let sum = 0;
    for (let i = 0; i < seasons.length && i < 100; i++) {
      if (i > 0 && seasons[i] !== seasons[i - 1] + 1) break;
      sum += await this.episodeCount(slug, seasons[i]);
      if (i === 0 && sum >= total - slack) return null;
      if (i > 0 && Math.abs(sum - total) <= slack) {
        console.log(this.site + " search: " + slug + " staffel-" + first + " to " + seasons[i] + " have " + sum + " episodes (media has " + total + ")");
        return [first, seasons[i]];
      }
      if (sum > total + slack) break;
    }
    return null;
  }

  // =================================================== titles and search terms

  /**
   * Every title of the media, then the typed query if it is not one of them.
   * The order doesn't depend on which title Seanime searched with, so its
   * romaji and English searches reach the same answer.
   */
  collectTitles(text: string, media: any): string[] {
    const titles: string[] = [];
    const add = (title: any) => {
      const t = String(title || "").trim();
      if (t && titles.indexOf(t) === -1) titles.push(t);
    };
    if (media) {
      add(media.englishTitle);
      add(media.romajiTitle);
      if (Array.isArray(media.synonyms)) for (const synonym of media.synonyms) add(synonym);
    }
    add(text);
    return titles;
  }

  /** First season number found in any of the titles, or 0. */
  /**
   * A season result whose episode count is off, while another season the
   * titles point to fits: "Season 2 Part 2" (also "Season 3") is staffel-3
   * on The Devil is a Part-Timer!, where staffel-2 is Part 1.
   */
  async otherSeasonIfFits(results: SearchResult[], titles: string[], season: number, total: number, media?: any): Promise<SearchResult[]> {
    if (total <= 0) return results;
    const others: number[] = [];
    // Where ani.zip places the media's first episode (TVDB numbering, which
    // the site mostly follows): Gintama Season 2 is staffel-5, Ace of the
    // Diamond act II staffel-3.
    if (media) {
      const start = await this.seasonStart(media);
      if (start && start.season > 0 && start.episode === 1 && start.season !== season) others.push(start.season);
    }
    let partSeason = 0;
    for (const title of titles) {
      const n = this.firstSeason([title], false);
      if (n > 0 && n !== season && others.indexOf(n) === -1) others.push(n);
      const part = String(title).match(/\b(?:part|cour|teil)\s*(\d)\b|\b(\d)(?:st|nd|rd|th)\s*(?:part|cour)\b/i);
      const partNo = part ? parseInt(part[1] || part[2], 10) : 0;
      if (partNo >= 2) {
        const next = season + partNo - 1;
        partSeason = partSeason || next;
        if (others.indexOf(next) === -1) others.push(next);
      }
    }
    if (others.length === 0) return results;
    const out: SearchResult[] = [];
    for (const result of results) {
      const id = this.parseId(result.id);
      if (id.season !== season || id.episodes.length || id.movies.length || id.seasons.length) {
        out.push(result);
        continue;
      }
      let replaced: SearchResult | null = null;
      // "Part 2" is the next tab when the site gives each part its own;
      // otherwise only when the marked season's count is off.
      const have = await this.seasonNumbers(id.slug);
      const partHasTab = partSeason > 0 && have.indexOf(partSeason) !== -1;
      if (partHasTab || (await this.episodeCount(id.slug, season)) !== total) {
        for (const other of partHasTab ? [partSeason] : others) {
          if (have.indexOf(other) !== -1 && (await this.episodeCount(id.slug, other)) === total) {
            console.log(this.site + " search: " + id.slug + " staffel-" + season + " doesn't have " + total + " episodes, staffel-" + other + " does");
            replaced = Object.assign({}, result, { id: result.id.replace(`|season:${season}`, `|season:${other}`), url: result.url.replace(`/staffel-${season}`, `/staffel-${other}`) });
            break;
          }
        }
      }
      out.push(replaced || result);
    }
    return out;
  }

  firstSeason(titles: string[], includeBareNumber: boolean = true): number {
    for (const title of titles) {
      const season = this.detectSeason(title, includeBareNumber);
      if (season) return season;
    }
    return 0;
  }

  /**
   * Season number found in a title, or 0 if there is no marker.
   * Handles "Season 2", "2nd Season", "Second Season", "S2", "x2"/"×2" and trailing "II".."VI".
   */
  detectSeason(title: string, includeBareNumber: boolean = true): number {
    const t = String(title || "");
    let m =
      t.match(/season\s*(\d+)/i) ||
      t.match(/(\d+)(?:st|nd|rd|th)\s+season/i) ||
      t.match(/\sS(\d{1,2})\s*$/) ||
      t.match(/(?:^|[^a-z0-9])[x×]\s?([2-9])(?![0-9])/i);
    if (m) return parseInt(m[1], 10);

    const words: { [k: string]: number } = { second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6 };
    m = t.match(/\b(second|third|fourth|fifth|sixth)\s+season\b/i);
    if (m) return words[m[1].toLowerCase()];

    const roman: { [k: string]: number } = { II: 2, III: 3, IV: 4, V: 5, VI: 6 };
    m = t.match(/\s(II|III|IV|V|VI)\s*$/);
    if (m) return roman[m[1]];

    return includeBareNumber ? this.bareSeasonNumber(t) : 0;
  }

  /**
   * A bare trailing number as season: "Kono Subarashii Sekai ni Shukufuku wo! 2".
   * Only a single digit 2-9, and not when the number belongs to the name
   * ("Kaiju No. 8", "Part 2", "Vol. 3"). Weaker than the other markers, so
   * search() checks that SerienStream really has that season.
   */
  bareSeasonNumber(title: string): number {
    const m = String(title || "").match(/(\S+)\s+([2-9])\s*$/);
    if (!m || /^(?:no|nr|part|teil|vol|volume|ep|episode|chapter|#)\.?$/i.test(m[1]) || /^\d/.test(m[1])) return 0;
    return parseInt(m[2], 10);
  }

  /** Removes the season marker so the site search finds the base show. */
  stripSeasonMarkers(title: string): string {
    return String(title || "")
      .replace(/\s*season\s*\d+/i, "")
      .replace(/\s*\d+(?:st|nd|rd|th)\s+season/i, "")
      .replace(/\s*\b(?:second|third|fourth|fifth|sixth)\s+season\b/i, "")
      .replace(/\sS\d{1,2}\s*$/, "")
      .replace(/(^|[^a-z0-9])[x×]\s?[2-9](?![0-9])/i, "$1")
      .replace(/\s(?:II|III|IV|V|VI)\s*$/, "")
      .replace(/(\S+)\s+[2-9]\s*$/, (all: string, word: string) => (this.bareSeasonNumber(all) ? word : all))
      .trim();
  }

  /** What to type into SerienStream's search: the title without season/format words. */
  searchTerm(text: string, maybeFilm: boolean): string {
    let term = this.stripSeasonMarkers(text).replace(/\b(?:the\s+)?movie\b/gi, "");
    if (maybeFilm) {
      // Only "(ONA)" or a trailing "OVA": a show can have such a word in its name.
      term = term
        .replace(/\(\s*(?:ova|oad|ona|tv|specials?)\s*\)/gi, "")
        .replace(/\s+(?:ova|oad|ona|specials?)\s*$/i, "");
    }
    term = term
      .replace(/\s+([:!?,])/g, "$1")
      .replace(/\s{2,}/g, " ")
      .replace(/[\s:\-–]+$/, "")
      .trim();
    return term || text;
  }

  // ============================================================= finding shows

  /** Search the site; if nothing is found (long or decorated titles), retry shorter. */
  async findShows(term: string): Promise<Show[]> {
    const shows = await this.suggestShows(term);
    if (shows.length > 0) return shows;

    // Shorter forms, most specific first: without a trailing number, up to the
    // first ":" or "-", up to the first ":", the first three words, the first
    // two, all but the last word, the first word ("Durarara!!").
    const candidates = [
      term.replace(/\s+\d+$/, ""),
      term.split(/\s*[:\-–]\s*/)[0],
      term.split(/\s*:\s*/)[0],
      term.split(/\s+/).slice(0, 3).join(" "),
      term.split(/\s+/).slice(0, 2).join(" "),
      term.split(/\s+/).slice(0, -1).join(" "),
      /^[^\s]{4,}/.test(term) ? term.split(/\s+/)[0] : "",
    ];
    const tried: string[] = [term];
    for (const candidate of candidates) {
      const shortTerm = candidate.trim();
      if (shortTerm.length < 3 || tried.indexOf(shortTerm) !== -1) continue;
      tried.push(shortTerm);
      console.log(this.site + " search: no results, retrying with " + JSON.stringify(shortTerm));
      // A shorter term finds more than the show: keep only names that still
      // fit the full term ("Shin" finds Shin-chan for "Shin Hokuto no Ken").
      const found = (await this.suggestShows(shortTerm)).filter((item: Show) => this.fitsTerm(item.name, term));
      if (found.length > 0) return found;
    }
    return shows;
  }

  /** A show's name without the year the site adds to tell versions apart: "Berserk (2016)" -> "Berserk". */
  bareName(name: string): string {
    return String(name || "").replace(/\s*\((?:19|20)\d\d\)\s*/g, " ").trim();
  }

  /** Whether a show name found by a shortened term still fits the full one. */
  fitsTerm(name: string, term: string): boolean {
    const own = this.titleWords(this.bareName(name));
    const other = this.titleWords(term);
    if (own.length === 0) return false;
    return this.nameFit(name, [term]) > 0.5 || own.every((w: string) => other.indexOf(w) !== -1);
  }

  /**
   * Shows found by searching with each title of the media (at most four
   * distinct search terms), merged and ordered by how well their name fits.
   */
  async findShowsForTitles(titles: string[], maybeFilm: boolean): Promise<Show[]> {
    const terms: string[] = [];
    for (const title of titles) {
      const term = this.searchTerm(title, maybeFilm);
      if (term && terms.map((t: string) => t.toLowerCase()).indexOf(term.toLowerCase()) === -1) terms.push(term);
    }
    // Sorted so both of Seanime's searches use the same terms in the same order.
    terms.sort();

    const shows: Show[] = [];
    const seen: { [slug: string]: boolean } = {};
    for (const term of terms.slice(0, 4)) {
      for (const item of await this.findShows(term)) {
        const slug = this.slugOf(item);
        if (!seen[slug]) {
          seen[slug] = true;
          shows.push(item);
        }
      }
    }

    // Nothing found (the search ignores titles like "X", "C3", "Chibi☆Devi!"):
    // try the show page each title would have.
    if (shows.length === 0) {
      for (const title of titles.slice(0, 3)) {
        const item = await this.showBySlug(this.slugify(title));
        if (item && !seen[this.slugOf(item)]) {
          seen[this.slugOf(item)] = true;
          shows.push(item);
        }
      }
    }

    const fit = (item: Show) => this.nameFit(item.name, titles);
    shows.sort((a: Show, b: Show) => fit(b) - fit(a) || (this.slugOf(a) < this.slugOf(b) ? -1 : 1));
    console.log(this.site + " search: shows for all titles: " + JSON.stringify(shows.map((item: Show) => this.slugOf(item))));
    return shows;
  }

  /**
   * Leave out shows that started more than a year after the media did: a
   * show can't hold something older than itself (Saint Seiya 1986 is not the
   * 2019 remake that has the same name), when an older show that fits the
   * name is there. Only the first few shows are checked.
   */
  async dropNewerShows(shows: Show[], media: any): Promise<Show[]> {
    const year = media && media.startDate && Number(media.startDate.year);
    if (!year || shows.length < 2) return shows;
    const kept: Show[] = [];
    const dropped: string[] = [];
    for (let i = 0; i < shows.length; i++) {
      const started = i < this.filmLookupLimit ? await this.showYear(this.slugOf(shows[i])) : 0;
      if (started && started > year + 1) dropped.push(this.slugOf(shows[i]) + " (" + started + ")");
      else kept.push(shows[i]);
    }
    // The site's year is sometimes the German release, so a newer show only
    // goes when an older one with a fitting name is there instead.
    const titles = [media.romajiTitle, media.englishTitle].filter(Boolean);
    if (!dropped.length || !kept.some((item: Show) => this.nameFit(item.name, titles) >= 0.5)) return shows;
    console.log(this.site + " search: left out shows newer than the media (" + year + "): " + dropped.join(", "));
    return kept;
  }

  /** The year a show started, from its page ("2019 – 2025"), or 0. */
  async showYear(slug: string): Promise<number> {
    const page = await this.fetchText(`${this.base}/${this.section}/${slug}`);
    const m = page.match(/series-hero__meta[\s\S]{0,400}?\/jahr\/(\d{4})/);
    return m ? parseInt(m[1], 10) : 0;
  }

  /** "Chibi☆Devi!" -> "chibi-devi", the way the site builds its links. */
  slugify(title: string): string {
    let text = String(title || "").toLowerCase();
    try {
      text = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    } catch (e) {
      // no String.normalize
    }
    return text.replace(/ß/g, "ss").replace(/['’`]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  }

  /** The show at /<section>/<slug>, if that page exists, named by its heading. */
  async showBySlug(slug: string): Promise<Show | null> {
    if (!slug) return null;
    const page = await this.fetchText(`${this.base}/${this.section}/${slug}`);
    const m = page.match(/<h1[^>]*series-hero__title[^>]*>([\s\S]*?)<\/h1>/i);
    if (!m) return null;
    const name = this.decodeEntities(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (!name) return null;
    console.log(this.site + " search: found the show page " + slug + " (" + name + ") directly");
    return { name, url: `/${this.section}/${slug}` };
  }

  /** Shows from the site's suggest API; falls back to the search page if the API fails. */
  async suggestShows(term: string): Promise<Show[]> {
    const key = term.toLowerCase();
    const cached = this.suggestCache[key];
    if (cached && Date.now() - cached.at < this.pageCacheMs) return cached.shows.slice();
    const shows = await this.suggestShowsUncached(term);
    if (shows.length > 0) {
      const keys = Object.keys(this.suggestCache);
      if (keys.length >= 200) for (const k of keys.slice(0, 50)) delete this.suggestCache[k];
      this.suggestCache[key] = { at: Date.now(), shows };
    }
    return shows.slice();
  }

  async suggestShowsUncached(term: string): Promise<Show[]> {
    const res = await this.siteFetch(`${this.base}/api/search/suggest?term=${encodeURIComponent(term)}`, {
      headers: {
        "Accept": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "Referer": `${this.base}/`,
      },
    });

    const text = res.text;
    if (this.isBlockPage(text)) return [];
    if (!text || text.trim().startsWith("<")) {
      console.log(this.site + " search: non-JSON response, status " + res.status + ": " + text.slice(0, 200));
      return this.searchPageShows(term);
    }

    let data: any;
    try {
      data = JSON.parse(text);
    } catch (e) {
      console.log(this.site + " search: JSON parse failed: " + text.slice(0, 200));
      return this.searchPageShows(term);
    }

    const shows = this.showList(data);
    if (!shows) {
      console.log(this.site + " search: unexpected response shape: " + text.slice(0, 200));
      return this.searchPageShows(term);
    }
    return shows;
  }

  /** { name, url } per show of a suggest response ({ shows: [...] }), or null if the shape is unknown. */
  showList(data: any): Show[] | null {
    const lists = data ? [data, data.shows, data.series, data.results] : [];
    const raw = lists.find((list: any) => Array.isArray(list));
    if (!raw) return null;

    const shows: Show[] = [];
    for (const entry of raw) {
      if (!entry) continue;
      const path = this.showPath(entry.url || entry.link || entry.href);
      if (path) shows.push({ name: String(entry.name || entry.title || ""), url: path });
    }
    return shows;
  }

  /** "/<section>/<slug>" from a link to a show (absolute or not), or "". */
  showPath(link: any): string {
    let path = String(link || "").replace(/^https?:\/\/[^/]+/i, "");
    if (path && path.charAt(0) !== "/") path = "/" + path;
    const m = path.match(new RegExp(`^/${this.section}/([^/?#]+)`));
    return m ? `/${this.section}/${m[1]}` : "";
  }

  /** Fallback search: the show links on the site's search page. */
  async searchPageShows(term: string): Promise<Show[]> {
    const q = encodeURIComponent(term);
    // Leave out navigation, header, footer and sidebars: their links aren't results.
    const html = (await this.fetchText(`${this.base}/suche?q=${q}&term=${q}`)).replace(
      /<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi,
      " "
    );
    const re = new RegExp(`<a\\b[^>]*href="(?:https?://[^"/]+)?/${this.section}/([^"/?#]+)"[^>]*>([\\s\\S]*?)</a>`, "gi");

    const shows: Show[] = [];
    const seen: { [slug: string]: boolean } = {};
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const name = this.decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      if (!name || seen[m[1]] || this.nameFit(name, [term]) === 0) continue;
      seen[m[1]] = true;
      shows.push({ name, url: `/${this.section}/${m[1]}` });
    }
    console.log(this.site + " search: search page found " + shows.length + " show(s) for " + JSON.stringify(term));
    return shows;
  }

  // ============================================================= manual search

  /** Turn each show into results; only the first `limit` shows are expanded. */
  async expandShows(
    shows: Show[],
    limit: number,
    single: (item: Show) => SearchResult,
    expand: (item: Show, slug: string) => Promise<SearchResult[]>
  ): Promise<SearchResult[]> {
    const results: SearchResult[] = [];
    for (let i = 0; i < shows.length; i++) {
      if (i >= limit) {
        results.push(single(shows[i]));
        continue;
      }
      const expanded = await expand(shows[i], this.slugOf(shows[i]));
      for (const result of expanded) results.push(result);
    }
    return results;
  }

  /** Manual search entries for one show: its seasons, then its Filme entries. */
  async manualEntries(
    item: Show,
    slug: string,
    dub: boolean,
    single: (item: Show) => SearchResult
  ): Promise<SearchResult[]> {
    const nums = await this.seasonNumbers(slug);
    const seasons = nums.filter((n: number) => n > 0);
    const hasFilms = nums.indexOf(0) !== -1;

    const results: SearchResult[] = [];
    if (seasons.length > 1) {
      for (const n of seasons) {
        results.push(this.makeResult(item, dub, { season: n, title: `${item.name} (Staffel ${n})` }));
      }
    } else if (seasons.length === 1 || !hasFilms) {
      results.push(single(item));
    }

    if (hasFilms) {
      for (const film of await this.filmList(slug)) results.push(this.manualFilmResult(item, film, dub));
    }
    return results;
  }

  /** A Filme entry as a manual search entry: "Show - Title (OVA 4)". */
  manualFilmResult(item: Show, film: Film, dub: boolean): SearchResult {
    const label = `${film.tag || "Film"} ${film.number}`;
    const name = film.title || film.alt;
    const title = name ? `${item.name} - ${name} (${label})` : `${item.name} (${label})`;
    return this.makeResult(item, dub, { movie: film.number, title });
  }

  // ================================================================= Filme tab

  /**
   * Entries of a show's Filme tab (staffel-0), in page order. Each table row
   * has a number, a German title and the original (usually English) title
   * with markers such as "[Movie]", "[OVA2 S5 E27]" or "[Episode S02E12.5]".
   */
  async filmList(slug: string): Promise<Film[]> {
    const page = await this.fetchText(`${this.base}/${this.section}/${slug}/staffel-0`);
    const numbers = this.episodeNumbers(slug, 0, page).slice(0, this.maxFilms);

    // Read the table by row. If that fails, fall back to the tagged titles,
    // then to each entry's own page (only the first 20: one request each).
    let films: Film[];
    const rows = this.tableRows(page, numbers);
    const labels = rows ? [] : this.taggedTitles(page);
    if (rows) {
      films = numbers.map((n: number, i: number) => ({
        number: n,
        title: rows[i].title,
        alt: rows[i].alt,
        tag: rows[i].tag,
        season: rows[i].season,
      }));
    } else if (labels.length === numbers.length) {
      films = numbers.map((n: number, i: number) => ({ number: n, title: labels[i].title, alt: "", tag: labels[i].tag, season: 0 }));
    } else {
      const titles = await Promise.all(
        numbers.map((n: number, i: number) => (i < 20 ? this.filmPageTitle(slug, n) : Promise.resolve("")))
      );
      films = numbers.map((n: number, i: number) => ({ number: n, title: titles[i], alt: "", tag: "", season: 0 }));
    }

    console.log(
      this.site + " search: " + slug + " has " + films.length + " movie/OVA entries: " +
        JSON.stringify(films.map((f) => (f.tag ? "[" + f.tag + "] " : "") + (f.title || f.alt) + (f.season ? " (S" + f.season + ")" : "")))
    );
    return films;
  }

  /** One parsed row per entry number, or null if any row can't be found. */
  tableRows(html: string, numbers: number[]): FilmRow[] | null {
    return this.tableRowsByClass(html, numbers) || this.tableRowsByText(html, numbers);
  }

  /**
   * Rows read from the table's markup: each <tr> links its entry, the German
   * title is <strong class="episode-title-ger">, the original one
   * <span class="episode-title-eng">. null if a row is missing.
   */
  tableRowsByClass(html: string, numbers: number[]): FilmRow[] | null {
    const byNumber: { [n: number]: FilmRow } = {};
    for (const tr of html.split(/<tr\b/i).slice(1)) {
      const row = tr.split(/<\/tr>/i)[0];
      const link = row.match(/\/staffel-\d+\/episode-(\d+)/);
      if (!link) continue;
      const text = (cls: string) => {
        const m = row.match(new RegExp(`<(?:strong|span)\\b[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>([\\s\\S]*?)</(?:strong|span)>`, "i"));
        return m ? this.decodeEntities(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";
      };
      const german = text("episode-title-ger");
      const original = text("episode-title-eng");
      if (!german && !original) continue;
      const n = parseInt(link[1], 10);
      if (!(n in byNumber)) byNumber[n] = this.parseFilmRow(original || german, german);
    }
    const rows: FilmRow[] = [];
    for (const n of numbers) {
      if (!(n in byNumber)) return null;
      rows.push(byNumber[n]);
    }
    return rows.length ? rows : null;
  }

  /** Older layout: rows from the page's text, in order. */
  tableRowsByText(html: string, numbers: number[]): FilmRow[] | null {
    const nodes = this.textNodes(html);
    let cursor = nodes.findIndex((t: string) => /^titel$/i.test(t));
    if (cursor < 0) cursor = 0;

    const junk = /^(hoster|dub|sub|titel|sprache|wo anschauen|#)$/i;
    const rows: FilmRow[] = [];
    for (const n of numbers) {
      let i = -1;
      for (let j = cursor; j < nodes.length - 1; j++) {
        if (nodes[j] === String(n)) {
          i = j;
          break;
        }
      }
      if (i < 0) return null;

      // The row's text up to the next row's number: German title, then the
      // original title (some rows only have the latter).
      const texts: string[] = [];
      for (let j = i + 1; j < nodes.length && j <= i + 5; j++) {
        if (/^\d+$/.test(nodes[j])) break;
        if (!junk.test(nodes[j])) texts.push(nodes[j]);
      }
      if (texts.length === 0) return null;
      rows.push(this.parseFilmRow(texts.length >= 2 ? texts[1] : texts[0], texts[0]));
      cursor = i + 1;
    }
    return rows;
  }

  /** Title, German title, kind tag and season marker of one table row. */
  /**
   * Title, German title, kind tag and season of one table row. The markers
   * the Filme tabs use (checked on all 2,516 shows, 6 Dec 2026), in brackets
   * or parentheses, often several per row:
   *   kind    [Movie] [Film] [Compilation Movie 1]           -> Movie
   *           [OVA] [OVA 2] [OVA1 S4 E26] [OVA 1/4] [ONA]   -> OVA
   *           [Special] [Spcecial] [Special 170+1] [Bonus] [Recap]
   *           [Recap-Episode 3]                              -> Special
   *           [Episode 0] [Epiosde 0] [Ep1] alone: no kind (stripped from the title)
   *   season  [S2] (S02) [S01E14] [S4 E26] [Season 1] (Recap Season 1)
   *           [Special S1 E1a] [100 Years Quest (S9) Recap] [Fortsetzung nach S02]
   * Movie beats OVA beats Special when a row has several.
   */
  parseFilmRow(original: string, german: string): FilmRow {
    // "[100 Years Quest (S9) Recap E13,5]": a bracket group may hold a parenthesis.
    const groupRe = /\[[^\]]*\]?|\([^)]*\)?/g;
    const groups = (original + " " + german).match(groupRe) || [];
    const ownGroups = original.match(groupRe) || groups;
    const kinds = ownGroups.length ? ownGroups : groups;
    let tag = "";
    const rank: { [k: string]: number } = { "": 0, Special: 1, OVA: 2, Movie: 3 };
    for (const group of kinds) {
      let kind = "";
      if (/\b(?:movie|film)\b/i.test(group)) kind = "Movie";
      else if (/\b(?:ova|oad|ona)\d*\b/i.test(group)) kind = "OVA";
      else if (/\bsp\w*cial\b|\bbonus\b|\brecap\b/i.test(group)) kind = "Special";
      if (rank[kind] > rank[tag]) tag = kind;
    }

    // The season, from a marker group (a "S2" in a real title doesn't count),
    // or "S5 E26" anywhere.
    let season = 0;
    for (const group of groups) {
      const m = group.match(/\b(?:S|Season|Staffel)\s*0*(\d{1,2})(?!\d)/i);
      if (m) {
        season = parseInt(m[1], 10);
        break;
      }
    }
    if (!season) {
      const m = (original + " " + german).match(/\bS(\d{1,2})\s*E\d/i);
      if (m) season = parseInt(m[1], 10);
    }

    // Drop the marker groups; keep everything else, including "(1)" / "[Part 2]" / "(Teil 2)".
    const marker =
      /\s*[\[(]\s*(?:movie|film|compilation|ova|oad|ona|sp\w*cial|episode|epiosde|ep\.?\s*\d|bonus|recap|season|staffel|fortsetzung|weitere fortsetzung|first \d+ episodes|s\d{1,2}(?:\s*e[\d,.]+[a-z]?)?\s*(?:part [^\])]*)?[\])])[^\])]*[\])]?/gi;
    const clean = (text: string) =>
      text
        // "[MHA Memories: Special]" keeps "MHA Memories"; "[Recap S2 E5,6]" goes.
        .replace(/\s*\[([^\]]*\b(?:recap|bonus|special|ova|movie)\b[^\]]*)\]/gi, (_m: string, inner: string) => {
          const rest = inner
            .replace(/\([^)]*\)/g, " ")
            .replace(/\b(?:recap|bonus|sp\w*cial|ova|oad|ona|movie|film|compilation|episode|ep|season|staffel|part|teil)\b/gi, " ")
            .replace(/\b[se]\d+[\d,.]*[a-z]?\b/gi, " ")
            .replace(/[+:|/,.\-]+/g, " ")
            .replace(/\s+/g, " ")
            .trim();
          return /[a-z]{2,}/i.test(rest) ? " " + rest + " " : " ";
        })
        .replace(marker, " ")
        .replace(/\s+/g, " ")
        .trim();

    return { title: clean(original), alt: clean(german), tag, season };
  }

  /** Fallback reader: titles that end in a "[Movie]", "[OVA]" or "[Special]" tag. */
  taggedTitles(html: string): { title: string; tag: string }[] {
    const nodes = this.textNodes(html);
    let found: { title: string; tag: string }[] = [];
    for (let i = 0; i < nodes.length; i++) {
      const m = nodes[i].match(/^(.*?)\s*\[(Movie|Film|OVA|OAD|ONA|Special|Spcecial|Bonus|Recap)\]$/i);
      if (!m) continue;
      const title = m[1] || (i > 0 ? nodes[i - 1] : ""); // the tag may sit in its own element
      if (!title) continue;
      const word = m[2].toLowerCase();
      const tag = word === "movie" || word === "film" ? "Movie" : /^(ova|oad|ona)$/.test(word) ? "OVA" : "Special";
      found.push({ title, tag });
    }

    // A responsive layout can repeat the whole table; keep one copy.
    const half = found.length / 2;
    if (found.length > 1 && found.length % 2 === 0) {
      const same = found.slice(0, half).every((f, i) => f.title === found[half + i].title);
      if (same) found = found.slice(0, half);
    }
    return found;
  }

  /** Last-resort reader: the title on a Filme entry's own page ("" if unreadable). */
  async filmPageTitle(slug: string, k: number): Promise<string> {
    const page = await this.fetchText(this.episodeUrl(slug, 0, k));
    const h1 = page.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (!h1) return "";

    // Some pages put the title inside the heading ("... · Episode 2 Choker Game"),
    // others in the first text after it.
    const headingText = h1[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const inHeading = headingText.match(/Episode\s+\d+\s+(.+)$/i);
    const afterHeading = page
      .slice((h1.index || 0) + h1[0].length)
      .match(/^\s*(?:<[^>]+>\s*)*([^<\s][^<]*)/);
    const raw = inHeading ? inHeading[1] : afterHeading ? afterHeading[1] : "";
    if (!raw) return "";

    const title = this.decodeEntities(raw)
      .replace(/\s+/g, " ")
      .replace(/\s*\[(?:Movie|Film|OVA|OAD|ONA|Special|Spcecial|Bonus|Recap)\]\s*$/i, "")
      .trim();
    if (title.length < 2 || title.length > 200 || /staffel|episode/i.test(title)) return "";
    // Page furniture that can follow the heading is not a title.
    if (/^(hoster|audio|deutsch|englisch|japanisch|untertitel|synchron|sprache)\b/i.test(title)) return "";
    return title;
  }

  // ============================================================= film matching

  /**
   * Rank what each show offers for a movie/OVA/special/ONA media, best first.
   * The best one carries the exact title Seanime searched with, so Seanime's
   * own title comparison settles on it. Returns [] when the media is an ONA
   * that fits no Filme entry (it is then treated as a series).
   */
  async matchFilms(
    shows: Show[],
    media: any,
    titles: string[],
    season: number,
    format: string,
    filmFormat: boolean,
    dub: boolean,
    queryText: string
  ): Promise<SearchResult[]> {
    const total = Math.max(0, Number(media.episodeCount) || 0);
    const episodeTitles = await this.episodeTitles(media, total);
    const candidates: FilmCandidate[] = [];

    for (let i = 0; i < shows.length && i < this.filmLookupLimit; i++) {
      const item = shows[i];
      const slug = this.slugOf(item);
      const hasFilms = (await this.seasonNumbers(slug)).indexOf(0) !== -1;
      const showFit = this.nameFit(item.name, titles);

      // The media may have a show page of its own (a movie or OVA series).
      // Next to a Filme tab, that needs the episode count to agree.
      if (filmFormat) {
        let isShow = this.sameName(item.name, titles);
        if (isShow && hasFilms) isShow = total > 1 && (await this.episodeCount(slug, season || 1)) === total;
        // A film is a show page of its own only if that page has its episode count.
        else if (isShow) {
          const count = await this.episodeCount(slug, season || 1);
          isShow = count === Math.max(1, total) || (format === "MOVIE" && count === 1);
        }

        // A single film that the show lists as one episode of a season of
        // films (the Garden of Sinners chapters are staffel-1 episodes 1-8).
        if (!isShow && total <= 1) {
          // "The Legend of Hei 2" reads as season 2; a show without that
          // season may list the films as episodes of staffel-1 instead.
          const hasSeason = !season || (await this.seasonNumbers(slug)).indexOf(season) !== -1;
          const staffel = hasSeason ? season || 1 : 1;
          const pick = await this.filmEpisodeInSeason(slug, staffel, titles, item.name, {
            number: hasSeason ? 0 : season,
            // Not a show that started years after the film (Spriggan 1998 vs. the 2022 series).
            filmsOnly:
              !hasFilms &&
              this.sameName(item.name, titles) &&
              !((await this.showYear(slug)) > (Number(media.startDate && media.startDate.year) || 9999) + 1),
          });
          if (pick) {
            candidates.push({
              score: pick.score + 0.5 * showFit,
              evidence: true,
              film: true,
              slug,
              why: `${slug} staffel-${staffel} episode ${pick.episode} (${pick.why})`,
              build: (title: string) =>
                this.makeResult(item, dub, { season: staffel, episodes: [pick.episode, pick.episode], title: title || `${item.name}: ${pick.title}` }),
            });
          }
        }
        // A show page that is not the film's own: only with the film's episode count.
        const countFits = async () => {
          const count = await this.episodeCount(slug, season || 1);
          return count > 0 && Math.abs(count - Math.max(1, total)) <= Math.round(Math.max(1, total) * 0.1);
        };
        if (isShow || (!hasFilms && (await countFits()))) {
          candidates.push({
            score: isShow ? 2.5 : showFit >= 0.8 ? 2 * showFit : 0.2 * showFit,
            evidence: isShow || showFit >= 0.8,
            film: false,
            slug,
            why: `${slug} as a show (name fit ${showFit.toFixed(2)})`,
            build: (title: string) =>
              this.makeResult(item, dub, season ? { season, title: title || item.name } : { title: title || item.name }),
          });
        }
      }
      if (!hasFilms) continue;

      const filmEntries = await this.filmList(slug);
      const unit = this.bestFilmUnit(filmEntries, titles, item.name, season, format, total, episodeTitles);
      if (!unit) continue;
      const numbers = unit.films.map((f) => f.number);
      candidates.push({
        score: unit.score + 0.5 * showFit,
        evidence: unit.evidence,
        film: true,
        slug,
        named: unit.films.every((f) => this.hasOwnName([f.title || f.alt, f.alt || f.title], item.name)),
        soleMovie: unit.films.length === 1 && unit.films[0].tag === "Movie" && filmEntries.filter((f) => f.tag === "Movie").length === 1,
        why: `${slug} film ${numbers.join("+")} (${unit.why})`,
        build: (title: string) => this.makeResult(item, dub, { movie: numbers, title: title || this.filmName(item, unit.films) }),
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    for (const c of candidates.slice(0, 5)) {
      console.log(this.site + " match: " + c.score.toFixed(2) + (c.evidence ? " " : " (guess) ") + c.why);
    }
    if (candidates.length === 0) return [];

    if (filmFormat && !candidates[0].evidence) {
      // A guess is fine for a title that only says what it is ("... OVA",
      // "... Special"), not for one with a name of its own that no entry has:
      // that film isn't on SerienStream.
      const top = candidates[0];
      const show = shows.find((item: Show) => this.slugOf(item) === top.slug);
      // A generic entry ("Cowboy Bebop: The Movie") may still be it.
      // A movie needs more than a guess, unless the entry is plainly named
      // ("Cowboy Bebop: The Movie") or the show's only [Movie] entry.
      if (format === "MOVIE" && top.named !== false && !top.soleMovie) {
        console.log(this.site + " match: no Filme entry fits the movie \"" + titles[0] + "\": not on " + this.site);
        return [];
      }
      if (show && top.named !== false && this.hasOwnName(titles, show.name)) {
        console.log(this.site + " match: no Filme entry fits \"" + titles[0] + "\", and it has a name of its own: not on " + this.site);
        return [];
      }
    }

    if (!filmFormat && !candidates[0].evidence) {
      // An ONA that fits no Filme entry is usually a normal series. But if the
      // title names a season ("Season 5 OVA") and that season's episode count
      // is far off the media's (25 vs 2), the season is wrong: keep the guess.
      const top = candidates[0];
      if (!top.film || !season || !total || (await this.seasonFits(top.slug, season, total))) {
        console.log(this.site + " match: no film entry fits, treating it as a series");
        return [];
      }
      console.log(this.site + " match: staffel-" + season + " doesn't have " + total + " episodes, keeping the best film guess");
    }
    return candidates.map((c, i) => c.build(i === 0 ? queryText : ""));
  }

  /**
   * Whether the media's title has words beyond the show's name, kind words
   * and numbers. Titles that spell out the show's name are trusted ("Rurouni
   * Kenshin: Ishin Shishi e no Requiem"); a title in another language
   * ("Tensei Shitara Slime Datta Ken OVA") only counts when none does.
   */
  hasOwnName(titles: string[], showName: string): boolean {
    const drop = this.titleWords(this.bareName(showName));
    const extra = (title: string) =>
      this.titleWords(title, drop).filter((w: string) => !/^\d+$/.test(w) && (w.length >= 3 || /^[a-z]$/.test(w)) && !/^(?:oav|recap|bonus|extra|extras|picture|drama|gekijouban|gekijoban|shorts?|mini)$/.test(w));
    const all = titles.filter(Boolean);
    const spelled = all.filter((title: string) => {
      const words = this.titleWords(title);
      return drop.length > 0 && drop.every((w: string) => words.indexOf(w) !== -1);
    });
    if (spelled.length > 0) return spelled.some((title: string) => extra(title).length > 0);
    return all.length > 0 && all.every((title: string) => extra(title).length > 0);
  }

  /**
   * The film's number: the first number from 1 to 30 that follows the show's
   * name in a title ("Broken Blade 3", "Break Blade 3: Kyoujin no Ato"), or 0.
   */
  titleNumber(titles: string[], showName: string): number {
    const showWords = this.titleWords(this.bareName(showName));
    let plain = false;
    for (const title of titles) {
      const words = this.titleWords(title);
      const m = String(title || "").match(/(?:^|[\s:])(\d{1,2})(?=$|[\s:!.,-])/);
      if (m && !/\d\s*\/\s*\d/.test(title)) {
        const n = parseInt(m[1], 10);
        if (n >= 1 && n <= 30) return n;
      }
      if (words.length > 0 && words.every((w: string) => showWords.indexOf(w) !== -1)) plain = true;
    }
    return 0;
  }

  /**
   * The entry, or run of consecutive entries, that best fits the media.
   * Seanime sometimes bundles several Filme entries into one media, so runs
   * are scored as well as single entries:
   *   episodes (x3)  entry k's title vs the media's episode k title (ani.zip), 0..1
   *   title    (x2)  entry titles vs the media's titles, 0..1
   *   season         +1 per entry tagged with the media's season, -1 per other season
   *   kind           +0.3 per entry whose tag fits the format, -0.3 if it doesn't
   *   size           +0.5 if the run has as many entries as the media has
   *                  episodes, else -0.4 per entry too many or too few
   *   recency        a hair for newer entries, to break ties
   */
  bestFilmUnit(
    films: Film[],
    titles: string[],
    showName: string,
    season: number,
    format: string,
    total: number,
    episodeTitles: string[][] = []
  ): FilmUnit | null {
    if (films.length === 0) return null;

    // fits[i]: entry i vs the media's titles; episodeFits[i][k]: entry i as episode k+1.
    const fitOf = (film: Film, names: string[]) =>
      Math.max(this.titleFit(film.title, names, showName), this.titleFit(film.alt, names, showName));
    // "Psycho-Pass: The Movie" is only the show's name and a kind word: then
    // the entry named just as plainly is the one, not a film with a name of its own.
    const plainMedia = total <= 1 && !this.hasOwnName(titles, showName);
    // A numbered film ("Broken Blade 3", "Break Blade 3: ...") and Filme
    // entries numbered in a row ("Movie Edition Episode 3"): the same number fits.
    const entryNumber = (f: Film) => {
      for (const text of [f.title, f.alt]) {
        const m = String(text || "").match(/\b(?:episode|ep|part|teil|folge|film|movie|chapter|kapitel|vol(?:ume)?)\.?\s*(\d{1,2})\b(?![.,]\d)/i);
        if (m) return parseInt(m[1], 10);
      }
      return 0;
    };
    const mediaNumber = total <= 1 ? this.titleNumber(titles, showName) : 0;
    // Only entries of the media's own kind count ("Saishuushou 5" is no "[Special] Episode 5").
    const kindOf: { [k: string]: string } = { MOVIE: "Movie", OVA: "OVA", ONA: "OVA", SPECIAL: "Special" };
    const sameKind = (f: Film) => !kindOf[format] || f.tag === kindOf[format];
    const numberedRun = films.filter((f) => entryNumber(f) > 0 && sameKind(f)).length >= 2;
    // "Das Finale Part 5" is not "Das Finale [Part 4]": a part number that
    // differs rules an entry out, and one the media doesn't name makes it unsure.
    const partOf = (text: string) => {
      const m = String(text || "").match(/\b(?:part|teil)\s*(\d{1,2})\b/i);
      return m ? parseInt(m[1], 10) : 0;
    };
    const mediaPart = titles.map(partOf).find((n: number) => n > 0) || 0;
    const partCap = (f: Film) => {
      const own = partOf(f.title) || partOf(f.alt);
      if (!own || total > 1) return 1;
      if (!mediaPart) return 0.5;
      return own === mediaPart ? 1 : 0;
    };
    const fits = films.map((f) =>
      partCap(f) * Math.max(
        fitOf(f, titles),
        plainMedia && !this.hasOwnName([f.title || f.alt, f.alt || f.title], showName) ? 0.9 : 0,
        mediaNumber && numberedRun && sameKind(f) && entryNumber(f) === mediaNumber ? 0.85 : 0
      )
    );
    const episodeFits = films.map((f) => episodeTitles.map((names) => (names && names.length > 0 ? fitOf(f, names) : 0)));

    const kind = this.kindTags(format);
    const newest = films[films.length - 1].number || 1;

    let best: FilmUnit | null = null;
    for (const unit of this.filmRuns(films, fits, episodeFits, season, total)) {
      const n = unit.length;
      const mean = (f: (i: number) => number) => unit.reduce((sum, i) => sum + f(i), 0) / n;
      const title = mean((i) => fits[i]);
      const episodes = episodeTitles.length > 0 ? unit.reduce((sum, i, k) => sum + (episodeFits[i][k] || 0), 0) / n : 0;
      const seasonScore = season ? mean((i) => (films[i].season === season ? 1 : films[i].season > 0 ? -1 : 0)) : 0;
      const kindScore = kind.length
        ? mean((i) => (!films[i].tag ? 0 : kind.indexOf(films[i].tag.toLowerCase()) !== -1 ? 0.3 : -0.3))
        : 0;
      const size = total > 0 ? (n === total ? 0.5 : -0.4 * Math.min(Math.abs(n - total), 3)) : n === 1 ? 0.2 : -0.2;
      const recency = (0.05 * films[unit[n - 1]].number) / newest;
      const score = 3 * episodes + 2 * title + seasonScore + kindScore + size + recency;

      if (!best || score > best.score) {
        best = {
          films: unit.map((i) => films[i]),
          score,
          evidence: episodes > 0 || title > 0 || seasonScore > 0,
          why: `episodes ${episodes.toFixed(2)}, title ${title.toFixed(2)}, season ${seasonScore.toFixed(1)}, kind ${kindScore.toFixed(1)}, size ${n}/${total || "?"}`,
        };
      }
    }
    return best;
  }

  /**
   * The runs of consecutive entries worth scoring (as index lists): every
   * single entry, every run of `total` entries, every run of entries that fit
   * by title or by season, and every run of `total` starting at the entry
   * that fits episode 1. Order matters: on a tie the earlier run wins.
   */
  filmRuns(films: Film[], fits: number[], episodeFits: number[][], season: number, total: number): number[][] {
    const runs: number[][] = [];
    const seen: { [key: string]: boolean } = {};
    const add = (from: number, to: number) => {
      const key = from + "-" + to;
      if (to < from || seen[key]) return;
      for (let i = from + 1; i <= to; i++) if (films[i].number !== films[i - 1].number + 1) return;
      seen[key] = true;
      const run: number[] = [];
      for (let i = from; i <= to; i++) run.push(i);
      runs.push(run);
    };
    // Every maximal stretch (of 2+ entries) where `ok` holds.
    const stretchesWhere = (ok: (i: number) => boolean) => {
      let start = -1;
      for (let i = 0; i <= films.length; i++) {
        if (i < films.length && ok(i)) {
          if (start < 0) start = i;
        } else {
          if (start >= 0 && i - 1 > start) add(start, i - 1);
          start = -1;
        }
      }
    };

    for (let i = 0; i < films.length; i++) add(i, i);
    if (total > 1) for (let i = 0; i + total <= films.length; i++) add(i, i + total - 1);
    stretchesWhere((i) => fits[i] > 0);
    if (season) stretchesWhere((i) => films[i].season === season);
    if (total > 1 && episodeFits.length > 0 && episodeFits[0].length > 0) {
      for (let i = 0; i + total <= films.length; i++) if (episodeFits[i][0] > 0) add(i, i + total - 1);
    }
    return runs;
  }

  /**
   * The episode of a season that is this film, for shows whose films are a
   * season's episodes rather than Filme entries, or null. Only for seasons that
   * are films (most rows tagged as such, e.g. "(Chronological 4th film)").
   * The pick is by title, or by the media's "Chapter N" number taken as the
   * N-th episode in page order:
   *   title fit >= 0.8          that episode
   *   "Chapter N" / "Kapitel N" episode N
   *   "Film N", "Movie N", "Part N" (only if no title fits at all)
   *   title fit >= 0.6          that episode
   */
  /**
   * A one-episode special that the site lists as an episode of a season: the
   * episode of the first show (whose name fits) whose title fits the media's
   * closely, with the same part number if either names one. null if none.
   */
  async specialInSeasons(shows: Show[], titles: string[], dub: boolean): Promise<SearchResult | null> {
    const contains = (name: string) => {
      const words = this.titleWords(this.bareName(name));
      return words.length > 0 && titles.some((t: string) => {
        const own = this.titleWords(t);
        return words.every((w: string) => own.indexOf(w) !== -1);
      });
    };
    const item = shows.find((s: Show) => this.sameName(s.name, titles) || contains(s.name) || this.nameFit(this.bareName(s.name), titles) >= 0.8);
    if (!item) return null;
    const slug = this.slugOf(item);
    const partOf = (text: string) => {
      const m = String(text || "").match(/\b(?:part|teil|special)\s*(\d{1,2})\b/i);
      return m ? parseInt(m[1], 10) : 0;
    };
    const mediaPart = titles.map(partOf).find((n: number) => n > 0) || 0;
    let best: { season: number; episode: number; fit: number; title: string } | null = null;
    for (const season of (await this.seasonNumbers(slug)).filter((n: number) => n > 0).slice(-6)) {
      const page = await this.fetchText(`${this.base}/${this.section}/${slug}/staffel-${season}`);
      const numbers = this.episodeNumbers(slug, season, page);
      const rows = numbers.length ? this.tableRows(page, numbers) : null;
      if (!rows) continue;
      rows.forEach((row, i) => {
        const name = row.title || row.alt;
        const part = partOf(row.title) || partOf(row.alt);
        if (mediaPart && part && part !== mediaPart) return;
        if (mediaPart && !part) return;
        const fit = Math.max(this.titleFit(row.title, titles, item.name), this.titleFit(row.alt, titles, item.name));
        if (fit >= 0.6 && (!best || fit > best.fit)) best = { season, episode: numbers[i], fit, title: name };
      });
    }
    if (!best) return null;
    const pick = best as { season: number; episode: number; fit: number; title: string };
    console.log(this.site + " match: the special is " + slug + " staffel-" + pick.season + " episode " + pick.episode + " (\"" + pick.title + "\", title " + pick.fit.toFixed(2) + ")");
    return this.makeResult(item, dub, { season: pick.season, episodes: [pick.episode, pick.episode] });
  }

  async filmEpisodeInSeason(
    slug: string,
    season: number,
    titles: string[],
    showName: string,
    hint: { number: number; filmsOnly: boolean } = { number: 0, filmsOnly: false }
  ): Promise<{ episode: number; title: string; score: number; why: string } | null> {
    const page = await this.fetchText(`${this.base}/${this.section}/${slug}/staffel-${season}`);
    const numbers = this.episodeNumbers(slug, season, page);
    if (numbers.length < 2 || numbers.length > this.maxFilms) return null;
    const rows = this.tableRows(page, numbers);
    if (!rows) return null;

    // Only seasons that are films: most rows tagged as such, or a short season
    // on the media's own show page with no Filme tab (The Legend of Hei: the
    // first film and "Episode 2", the second).
    const tagged = rows.filter((r) => r.tag).length;
    if (tagged * 2 < rows.length && !(hint.filmsOnly && rows.length <= 6)) return null;

    // Title fit, without the "(Chronological 4th film)" kind of note.
    const plain = (text: string) =>
      String(text || "")
        .replace(/\s*[\[(][^\])]*\b(?:film|movie|ova|oad|special)\b[^\])]*[\])]/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
    let best = -1;
    let bestFit = 0;
    rows.forEach((row, i) => {
      const fit = Math.max(this.titleFit(plain(row.title), titles, showName), this.titleFit(plain(row.alt), titles, showName));
      if (fit > bestFit) {
        bestFit = fit;
        best = i;
      }
    });

    // "Chapter 8" etc. in the media's titles, as a position in the list.
    let chapter = 0;
    let numbered = 0;
    for (const title of titles) {
      const strong = title.match(/\b(?:chapter|kapitel)\s*(\d{1,2})\b/i);
      const weak = title.match(/\b(?:film|movie|part|teil)\s*(\d{1,2})\b/i);
      if (strong && !chapter) chapter = parseInt(strong[1], 10);
      if (weak && !numbered) numbered = parseInt(weak[1], 10);
    }
    const at = (n: number) => (n >= 1 && n <= numbers.length ? n - 1 : -1);

    let index = -1;
    let why = "";
    if (best >= 0 && bestFit >= 0.8) {
      index = best;
      why = `title fit ${bestFit.toFixed(2)}`;
    } else if (at(chapter) >= 0) {
      index = at(chapter);
      why = `chapter ${chapter}`;
    } else if (bestFit === 0 && at(numbered) >= 0) {
      index = at(numbered);
      why = `number ${numbered}`;
    } else if (bestFit === 0 && at(hint.number) >= 0) {
      index = at(hint.number);
      why = `number ${hint.number} in the title`;
    } else if (bestFit === 0 && hint.filmsOnly && !this.hasOwnName(titles, showName)) {
      // Just the show's name: the first film.
      index = 0;
      why = "the show's own name";
    } else if (best >= 0) {
      index = best;
      why = `title fit ${bestFit.toFixed(2)}`;
    }
    if (index < 0) return null;

    const row = rows[index];
    return {
      episode: numbers[index],
      title: plain(row.title) || plain(row.alt) || `Episode ${numbers[index]}`,
      score: 1.5 + bestFit,
      why,
    };
  }

  /** Whether a show's season has about as many episodes as the media. */
  async seasonFits(slug: string, season: number, total: number): Promise<boolean> {
    const count = await this.episodeCount(slug, season);
    return count > 0 && Math.abs(count - total) <= Math.max(1, Math.round(total * 0.1));
  }

  /** AniList format -> the SerienStream tags that fit it. */
  kindTags(format: string): string[] {
    const kinds: { [k: string]: string[] } = {
      MOVIE: ["movie"],
      OVA: ["ova", "special"],
      SPECIAL: ["special", "ova"],
      ONA: ["ova", "special"],
    };
    return kinds[format] || [];
  }

  // =================================================================== ani.zip

  /** ani.zip's episode data for an AniList id (the source Seanime uses), or null. */
  async aniZip(id: string): Promise<any> {
    if (id in this.aniZipCache) return this.aniZipCache[id];
    let data: any = null;
    try {
      const res = await fetch(`https://api.ani.zip/v1/episodes?anilist_id=${id}`, { headers: { "Accept": "application/json" } });
      const text = await res.text();
      if (res.ok && text && text.trim().startsWith("{")) data = JSON.parse(text);
    } catch (e) {
      data = null;
    }
    this.aniZipCache[id] = data;
    return data;
  }

  /**
   * The media's episode titles from ani.zip, the source Seanime itself uses
   * for episode names: index k holds episode k+1's English and romaji titles.
   * [] if unavailable; generic names like "Episode 3" are left out.
   */
  async episodeTitles(media: any, total: number): Promise<string[][]> {
    const id = media && media.id ? String(media.id) : "";
    if (!id) return [];
    if (this.episodeTitleCache[id]) return this.episodeTitleCache[id];

    const data = await this.aniZip(id);

    const list: string[][] = [];
    const episodes = data && data.episodes ? data.episodes : {};
    const count = Math.min(total > 0 ? total : Number(data && data.episodeCount) || 0, 60);
    for (let k = 1; k <= count; k++) {
      const ep = episodes[String(k)];
      const names: string[] = [];
      if (ep && ep.title) {
        for (const key of ["en", "x-jat"]) {
          // ani.zip prefixes some titles: "Extra: The Tragedy of M?"
          const name = String(ep.title[key] || "")
            .replace(/^(?:extra|bonus|special|ova|oad)\s*\d*\s*[:\-–]\s*/i, "")
            .replace(/`/g, "'")
            .trim();
          const generic = /^(?:episode|ep\.?|ova|oad|special|movie|film)\s*\d*$/i.test(name);
          if (name && !generic && names.indexOf(name) === -1) names.push(name);
        }
      }
      list.push(names);
    }

    // Keep the list only if at least one episode has a usable title.
    const useful = list.some((names) => names.length > 0) ? list : [];
    console.log(this.site + " match: episode titles for AniList " + id + ": " + (useful.length ? JSON.stringify(useful.map((n) => n[0] || "")) : "none"));
    this.episodeTitleCache[id] = useful;
    return useful;
  }

  /** TVDB season/episode and absolute number of the media's first episode (ani.zip), or null. */
  async seasonStart(media: any): Promise<SeasonStart | null> {
    const id = media && media.id ? String(media.id) : "";
    if (!id) return null;
    const data = await this.aniZip(id);
    const first = data && data.episodes ? data.episodes["1"] : null;
    if (!first) return null;
    const start = {
      season: Number(first.seasonNumber) || 0,
      episode: Number(first.episodeNumber) || 0,
      absolute: Number(first.absoluteEpisodeNumber) || 0,
    };
    return start.season > 0 || start.absolute > 0 ? start : null;
  }

  // ========================================================== comparing titles

  /**
   * Meaningful words of a title: lower case, accents folded, filler and
   * format words dropped, plus any words in `drop` (the show's own name).
   */
  titleWords(title: string, drop: string[] = []): string[] {
    const stop = [
      "the", "a", "an", "of", "and", "to", "in", "on", "at", "for", "with", "is", "as",
      "no", "wo", "ni", "wa", "ga", "de",
      "der", "die", "das", "des", "dem", "den", "und", "ein", "eine", "im", "am", "zu",
      "movie", "film", "ova", "oad", "ona", "special", "specials", "episode", "season", "staffel", "part", "teil", "cour", "tv",
    ];
    let text = String(title || "").toLowerCase();
    try {
      text = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    } catch (e) {
      // no String.normalize: compare without folding
    }
    const words: string[] = [];
    for (const w of text.replace(/ß/g, "ss").replace(/['’`]/g, "").split(/[^a-z0-9]+/)) {
      if (w && stop.indexOf(w) === -1 && drop.indexOf(w) === -1 && words.indexOf(w) === -1) words.push(w);
    }
    return words;
  }

  /**
   * How well an entry title fits any of `titles` (0, or 0.6..1), ignoring the
   * show's own name: mostly the share of the shorter title's words found in
   * the other, a little the overall overlap. "Make It! Do-or-Die Survival
   * Training (1)" fits "My Hero Academia: Make It! Do-or-Die Survival Training".
   */
  titleFit(entry: string, titles: string[], showName: string): number {
    const drop = this.titleWords(showName);
    const own = this.titleWords(entry, drop);
    if (own.length === 0) return 0;

    let best = 0;
    for (const title of titles) {
      const other = this.titleWords(title, drop);
      if (other.length === 0) continue;
      // Same word, or one a longer form of the other ("legend" / "legende").
      const same = (a: string, b: string) =>
        a === b || (a.length >= 5 && b.length >= 5 && (a.startsWith(b) || b.startsWith(a)) && Math.abs(a.length - b.length) <= 2);
      const shared = own.filter((w: string) => other.some((o: string) => same(w, o)));
      if (shared.length === 0) continue;
      // One shared word is only enough when one side is that single word.
      if (shared.length === 1 && !((own.length === 1 || other.length === 1) && shared[0].length >= 3)) continue;
      const overlap = shared.length / Math.min(own.length, other.length);
      const dice = (2 * shared.length) / (own.length + other.length);
      best = Math.max(best, 0.7 * overlap + 0.3 * dice);
    }
    return best >= 0.6 ? best : 0;
  }

  /** Word overlap (Dice) between a show name and the media's best-fitting title. */
  nameFit(name: string, titles: string[]): number {
    const own = this.titleWords(name);
    let best = 0;
    for (const title of titles) {
      const other = this.titleWords(title);
      if (own.length === 0 || other.length === 0) continue;
      const shared = own.filter((w: string) => other.indexOf(w) !== -1).length;
      best = Math.max(best, (2 * shared) / (own.length + other.length));
    }
    return best;
  }

  /** True when one of the media's titles is exactly the show's name (season words aside). */
  sameName(name: string, titles: string[]): boolean {
    const own = this.titleWords(name);
    if (own.length === 0) return false;
    return titles.some((title: string) => {
      const other = this.titleWords(this.stripSeasonMarkers(title));
      return other.length === own.length && own.every((w: string) => other.indexOf(w) !== -1);
    });
  }

  // =========================================================== results and ids

  /** Build one search result; the id encodes season/movie/dub for findEpisodes. */
  makeResult(
    item: Show,
    dub: boolean,
    opts: { season?: number; seasons?: number[]; episodes?: number[]; movie?: number | number[]; title?: string }
  ): SearchResult {
    let id = this.slugOf(item);
    let url = `${this.base}${item.url}`;
    const movies = Array.isArray(opts.movie) ? opts.movie : opts.movie ? [opts.movie] : [];
    if (movies.length > 0) {
      // "movie:4" for one entry, "movie:4-5" for a run of consecutive entries
      id += `|movie:${movies.length > 1 ? `${movies[0]}-${movies[movies.length - 1]}` : movies[0]}`;
      url += `/staffel-0/episode-${movies[0]}`;
    } else if (opts.seasons && opts.seasons.length === 2) {
      // Several seasons played as one: "seasons:1-5".
      id += `|seasons:${opts.seasons[0]}-${opts.seasons[1]}`;
      url += `/staffel-${opts.seasons[0]}`;
    } else if (opts.season) {
      id += `|season:${opts.season}`;
      url += `/staffel-${opts.season}`;
      if (opts.episodes && opts.episodes.length === 2) id += `|eps:${opts.episodes[0]}-${opts.episodes[1]}`;
    }
    if (dub) id += "|dub";
    return { id, title: opts.title || item.name, url, subOrDub: dub ? "dub" : "sub" };
  }

  /** "Show: Title A + Title B" for a film result that is not the pick. */
  filmName(item: Show, films: Film[]): string {
    return item.name + ": " + films.map((f) => f.title || f.alt || "Film " + f.number).join(" + ");
  }

  slugOf(item: Show): string {
    return String(item.url).replace(`/${this.section}/`, "");
  }

  /** Split an id made by makeResult() back into its parts. */
  parseId(id: string): {
    slug: string;
    dub: boolean;
    season: number;
    episodes: number[];
    movies: number[];
    legacyMovie: boolean;
    seasons: number[];
  } {
    const parts = id.split("|");
    const seasonPart = parts.find((p: string) => p.startsWith("season:"));
    const episodePart = parts.find((p: string) => p.startsWith("eps:"));
    const moviePart = parts.find((p: string) => p.startsWith("movie:"));
    const spanPart = parts.find((p: string) => p.startsWith("seasons:"));
    const span = spanPart ? spanPart.slice(8).split("-").map((n: string) => parseInt(n, 10)) : [];
    const range = episodePart ? episodePart.slice(4).split("-").map((n: string) => parseInt(n, 10)) : [];
    return {
      slug: parts[0],
      dub: parts.indexOf("dub") !== -1,
      season: seasonPart ? parseInt(seasonPart.split(":")[1], 10) || 1 : 1,
      episodes: range.length === 2 && range[0] >= 1 && range[1] >= range[0] ? range : [],
      movies: moviePart ? this.parseRange(moviePart.split(":")[1]) : [],
      legacyMovie: parts.indexOf("movie") !== -1,
      seasons: span.length === 2 && span[0] >= 1 && span[1] > span[0] && span[1] - span[0] < 100 ? span : [],
    };
  }

  /** "4" -> [4], "4-5" -> [4, 5] (at most 50 entries). */
  parseRange(text: string): number[] {
    const [a, b] = String(text).split("-").map((n: string) => parseInt(n, 10));
    const start = a || 1;
    const end = b && b >= start ? Math.min(b, start + 49) : start;
    const out: number[] = [];
    for (let n = start; n <= end; n++) out.push(n);
    return out;
  }

  // ============================================================== site helpers

  /** Season numbers SerienStream lists for a show, ascending. 0 = the Filme tab. */
  async seasonNumbers(slug: string): Promise<number[]> {
    const page = await this.fetchText(`${this.base}/${this.section}/${slug}`);
    return this.collectNumbers(page, new RegExp(`/${this.section}/${this.escapeRegExp(slug)}/staffel-(\\d+)`, "gi"));
  }

  /** Number of distinct episodes on one season page. */
  async episodeCount(slug: string, season: number): Promise<number> {
    const page = await this.fetchText(`${this.base}/${this.section}/${slug}/staffel-${season}`);
    return this.episodeNumbers(slug, season, page).length;
  }

  /** Distinct episode numbers linked from a season page, ascending. */
  episodeNumbers(slug: string, season: number, html: string): number[] {
    return this.collectNumbers(html, new RegExp(`/${this.section}/${this.escapeRegExp(slug)}/staffel-${season}/episode-(\\d+)`, "gi"));
  }

  /** Distinct numbers captured by a global regex, ascending. */
  collectNumbers(html: string, re: RegExp): number[] {
    const nums: number[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const n = parseInt(m[1], 10);
      if (nums.indexOf(n) === -1) nums.push(n);
    }
    return nums.sort((a, b) => a - b);
  }

  /** GET a page of the site; "" if the request fails. */
  /**
   * fetch() for SerienStream, with the response body read. When the site rate
   * limits ("429 Zu viele Anfragen", or the suggest API's "Zu viele Versuche")
   * it waits as long as it asks (at most 10 s) and tries again, twice.
   */
  async siteFetch(url: string, init: any = {}): Promise<{ status: number; ok: boolean; text: string }> {
    let status = 0;
    let text = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(url, init);
      status = res.status;
      text = await res.text();
      const limited = status === 429 || /Zu viele (?:Anfragen|Versuche)/i.test(text.slice(0, 3000));
      if (!limited || attempt === 2) break;
      const headers: any = res.headers || {};
      const asked = parseInt(
        (typeof headers.get === "function" ? headers.get("retry-after") : headers["Retry-After"] || headers["retry-after"]) || "",
        10
      );
      const wait = Math.min(10, asked > 0 ? asked : 3 * (attempt + 1));
      console.log(this.site + ": rate limited at " + url + ", waiting " + wait + " s");
      if (typeof $sleep === "function") $sleep(wait * 1000);
    }
    return { status, ok: status >= 200 && status < 300, text };
  }

  async fetchText(url: string): Promise<string> {
    // Show and season pages are read several times per match: keep them a few minutes.
    const cached = this.pageCache[url];
    if (cached && Date.now() - cached.at < this.pageCacheMs) return cached.text;
    try {
      const res = await this.siteFetch(url, { headers: { "Referer": `${this.base}/` } });
      const text = this.isBlockPage(res.text) ? "" : res.text;
      if (res.ok && text) {
        const keys = Object.keys(this.pageCache);
        if (keys.length >= 200) for (const key of keys.slice(0, 50)) delete this.pageCache[key];
        this.pageCache[url] = { at: Date.now(), text };
      }
      return text;
    } catch (e) {
      console.log(this.site + ": request failed for " + url);
      return "";
    }
  }

  /**
   * True for the page German internet providers show instead of a site blocked
   * by the CUII ("Diese Webseite ist aus urheberrechtlichen Gründen nicht
   * verfügbar"). The block is in the provider's DNS, so nothing on this side
   * can reach the site; say so once in the log instead of failing quietly.
   */
  isBlockPage(text: string): boolean {
    const blocked = /urheberrechtlichen\s+Gr(?:ü|&uuml;|&#252;)nden|cuii\.info/i.test(String(text || "").slice(0, 3000));
    if (blocked && !this.blockLogged) {
      this.blockLogged = true;
      console.log(
        this.site + ": " + this.base + " is blocked by your internet provider: it returned the copyright block page " +
          "(\"Diese Webseite ist aus urheberrechtlichen Gründen nicht verfügbar\") instead of the site. " +
          "The block is in the provider's DNS, which Seanime uses."
      );
    }
    return blocked;
  }

  episodeUrl(slug: string, season: number, episode: number): string {
    return `${this.base}/${this.section}/${slug}/staffel-${season}/episode-${episode}`;
  }

  /** Visible text pieces of a page, in order. */
  textNodes(html: string): string[] {
    return html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .split(/<[^>]+>/)
      .map((text: string) => this.decodeEntities(text).replace(/\s+/g, " ").trim())
      .filter((text: string) => text.length > 0);
  }

  decodeEntities(text: string): string {
    return text
      .replace(/&amp;/g, "&")
      .replace(/&#0?39;|&apos;|&rsquo;/g, "'")
      .replace(/&quot;/g, '"');
  }

  escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // ================================================================== episodes

  async findEpisodes(id: string): Promise<EpisodeDetails[]> {
    const { slug, dub, season, episodes, movies, legacyMovie, seasons } = this.parseId(id);
    const dubSuffix = dub ? "|dub" : "";

    // Several seasons as one ("seasons:1-5"): their episodes in order, numbered 1..N.
    if (seasons.length === 2) {
      const all: EpisodeDetails[] = [];
      // Season pages four at a time: a long show has dozens of them.
      const list: number[] = [];
      for (let s = seasons[0]; s <= seasons[1]; s++) list.push(s);
      const pages: string[] = [];
      for (let i = 0; i < list.length; i += 4) {
        const part = await Promise.all(
          list.slice(i, i + 4).map((s: number) => this.fetchText(`${this.base}/${this.section}/${slug}/staffel-${s}`))
        );
        for (const page of part) pages.push(page);
      }
      for (let k = 0; k < list.length; k++) {
        const s = list[k];
        const html = pages[k];
        for (const n of this.episodeNumbers(slug, s, html)) {
          all.push({
            id: `${slug}/staffel-${s}/episode-${n}${dubSuffix}`,
            title: `Episode ${all.length + 1}`,
            number: all.length + 1,
            url: this.episodeUrl(slug, s, n),
          });
        }
      }
      console.log(this.site + " episodes: id=" + JSON.stringify(id) + " -> " + all.length + " episodes from staffel-" + seasons[0] + " to " + seasons[1]);
      return all;
    }

    // Filme entries: one episode each, numbered 1..N.
    if (movies.length > 0) {
      return movies.map((k: number, i: number) => ({
        id: `${slug}/staffel-0/episode-${k}${dubSuffix}`,
        title: movies.length > 1 ? `Episode ${i + 1} (Film ${k})` : `Film ${k}`,
        number: i + 1,
        url: this.episodeUrl(slug, 0, k),
      }));
    }

    // A season (an old "|movie" id lists the whole Filme tab).
    const staffel = legacyMovie ? 0 : season;
    const url = `${this.base}/${this.section}/${slug}/staffel-${staffel}`;
    console.log(this.site + " episodes: id=" + JSON.stringify(id) + " -> fetching " + url);

    const res = await this.siteFetch(url, { headers: { "Referer": `${this.base}/` } });
    const html = res.text;
    if (this.isBlockPage(html)) return [];
    if (!res.ok || !html) {
      console.log(this.site + " episodes: status " + res.status + " at " + url);
      return [];
    }

    const numbers = this.episodeNumbers(slug, staffel, html);
    if (numbers.length === 0) {
      console.log(this.site + " episodes: no episode links found at " + url);
    }

    // Part of a season ("eps:13-24"): only those episodes, numbered from 1.
    const part = episodes.length === 2;
    const from = part ? episodes[0] : 1;
    const shown = part ? numbers.filter((n: number) => n >= episodes[0] && n <= episodes[1]) : numbers;

    return shown.map((n: number) => ({
      id: `${slug}/staffel-${staffel}/episode-${n}${dubSuffix}`,
      title: `Episode ${n - from + 1}`,
      number: n - from + 1,
      url: this.episodeUrl(slug, staffel, n),
    }));
  }

  // =================================================================== servers

  async findEpisodeServer(episode: EpisodeDetails, server: string): Promise<EpisodeServer> {
    const wanted = String(server || "VidMoly").toLowerCase();
    if (["voe", "vidmoly", "filemoon", "doodstream"].indexOf(wanted) === -1) {
      throw new Error("Server " + server + " is not supported.");
    }

    const pageRes = await this.siteFetch(episode.url, {
      headers: { "User-Agent": this.userAgent, "Referer": `${this.base}/` },
    });
    const page = pageRes.text;
    if (this.isBlockPage(page)) {
      throw new Error(this.base + " is blocked by your internet provider (copyright block page instead of the site).");
    }
    if (!pageRes.ok || !page) {
      throw new Error("SerienStream episode page failed, status " + pageRes.status);
    }

    const buttons = this.parseHosterButtons(page);
    console.log(
      this.site + ": found " + buttons.length + " hoster button(s): " +
        buttons.map((b) => b.host + "[" + b.label + "]").join(", ")
    );

    const candidates = buttons.filter((b) => b.host.toLowerCase() === wanted);
    if (candidates.length === 0) {
      if (buttons.length === 0) {
        const at = page.indexOf("r?t=");
        const sample = page.slice(Math.max(0, at - 600), at + 400).replace(/\s+/g, " ");
        console.log(this.site + ": no hoster links recognised, page sample: " + sample);
      }
      throw new Error("No " + wanted + " link found for this episode.");
    }

    // Prefer the dub or sub button the user asked for, else take the first.
    // "Deutsch · Synchron" or a plain "Deutsch" is the German dub; anything with
    // "Untertitel" is a subtitled version.
    const wantDub = episode.id.indexOf("|dub") !== -1;
    const isDubLabel = (label: string) => /synchron/i.test(label) || (/deutsch/i.test(label) && !/untertitel/i.test(label));
    const pick =
      candidates.find((b) => (wantDub ? isDubLabel(b.label) : !isDubLabel(b.label))) || candidates[0];
    console.log(this.site + ": using " + wanted + " [" + pick.label + "]");

    const target = pick.path.indexOf("http") === 0 ? pick.path : this.base + pick.path;
    if (wanted === "voe") {
      // Seanime asks again for the same episode a few seconds after a stream froze at the start
      // ("Refreshing episode source"). Handing out VOE again can freeze the same way, so that retry
      // gets this episode's Doodstream file instead (a plain MP4, usually the same quality).
      const key = "voe-handed:" + episode.url + (wantDub ? "|dub" : "|sub");
      const last = Number($store.get(key) || 0);
      if (last > 0 && Date.now() - last < 90 * 1000) {
        $store.set(key, 0);
        const backup = await this.voeRetryBackup(buttons, wantDub, isDubLabel, episode.url);
        if (backup) return backup;
      }
      const voe = await this.resolveVoe(target, episode.url);
      $store.set(key, Date.now());
      return voe;
    }
    if (wanted === "filemoon") return this.resolveFilemoon(target, episode.url);
    if (wanted === "doodstream") return this.resolveDoodstream(target, episode.url);
    return this.resolveVidmoly(target, episode.url);
  }

  /** This episode's Doodstream file, listed under VOE, for Seanime's retry after VOE froze; null if none. */
  async voeRetryBackup(
    buttons: HosterButton[],
    wantDub: boolean,
    isDubLabel: (label: string) => boolean,
    episodeUrl: string,
  ): Promise<EpisodeServer | null> {
    const dood = buttons.filter((b) => b.host.toLowerCase() === "doodstream");
    const pick = dood.find((b) => (wantDub ? isDubLabel(b.label) : !isDubLabel(b.label)));
    if (!pick) return null;
    try {
      const target = pick.path.indexOf("http") === 0 ? pick.path : this.base + pick.path;
      const res = await this.resolveDoodstream(target, episodeUrl);
      if (!res || !res.videoSources || res.videoSources.length === 0) return null;
      console.log(this.site + ": VOE froze a moment ago, retry uses Doodstream [" + pick.label + "]");
      return {
        ...res,
        server: "VOE",
        videoSources: res.videoSources.map((v) => ({ ...v, quality: "Doodstream backup" })),
      };
    } catch (e) {
      return null;
    }
  }

  /** The hoster buttons (VOE, VidMoly, ...) of an episode page. */
  parseHosterButtons(page: string): HosterButton[] {
    const attr = (tag: string, name: string): string => {
      const m = tag.match(new RegExp(name + '="([^"]*)"'));
      return m ? m[1].replace(/&amp;/g, "&") : "";
    };

    const buttons = (page.match(/<button[^>]*data-play-url="[^"]+"[^>]*>/g) || []).map((tag: string) => ({
      path: attr(tag, "data-play-url"),
      host: attr(tag, "data-provider-name"),
      label: attr(tag, "data-language-label"),
    }));
    if (buttons.length > 0) return buttons;

    // Other markup: any link or data attribute pointing to a "/r?t=" redirect,
    // with the hoster's name from a nearby title/alt/data attribute.
    const found: HosterButton[] = [];
    const re = /(?:href|data-[a-z-]+)="((?:https?:\/\/[^"\/]+)?\/r\?t=[^"]+)"/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(page)) !== null) {
      const path = m[1].replace(/&amp;/g, "&");
      if (found.some((b) => b.path === path)) continue;
      const tagStart = page.lastIndexOf("<", m.index);
      const around = page.slice(tagStart, m.index + 600);
      const host = around.match(/data-provider-name="([^"]+)"|title="([^"]+)"|alt="([^"]+)"/i);
      const label = around.match(/data-language-label="([^"]+)"|data-lang(?:uage)?="([^"]+)"/i);
      found.push({
        path,
        host: host ? (host[1] || host[2] || host[3]).trim() : "",
        label: label ? (label[1] || label[2]).trim() : "",
      });
    }
    return found;
  }

  // ------------------------------------------------------------------- VidMoly

  async resolveVidmoly(target: string, referer: string): Promise<EpisodeServer> {
    const res = await fetch(target, { headers: { "User-Agent": this.userAgent, "Referer": referer } });
    const html = await res.text();
    if (!html) throw new Error("Empty Vidmoly response, status " + res.status);

    const m =
      html.match(/file\s*:\s*['"](https?:\/\/[^'"]+\.m3u8[^'"]*)['"]/i) ||
      html.match(/https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/i);
    if (!m) {
      console.log(this.site + ": no m3u8 in hoster page, status " + res.status + ": " + html.slice(0, 300));
      throw new Error("Could not find a stream URL in the Vidmoly page.");
    }

    return {
      server: "VidMoly",
      headers: { "Referer": "https://vidmoly.net/", "User-Agent": this.userAgent },
      videoSources: [{ url: (m[1] || m[0]).replace(/\\\//g, "/"), type: "m3u8", quality: "auto", subtitles: [] }],
    };
  }

  // ------------------------------------------------------------------ Filemoon

  /**
   * Filemoon: The site's play-url leads to a Filemoon domain (domains rotate),
   * which either plays through the newer player (an /api/videos/<id> answer
   * with AES-GCM encrypted sources) or has the stream in a packed script,
   * sometimes inside an iframe.
   */
  async resolveFilemoon(target: string, referer: string): Promise<EpisodeServer> {
    const opened = await this.openHoster(target, referer);
    let res: any = null;
    let html = opened.html;
    let pageUrl: string = opened.url;
    console.log(this.site + ": Filemoon page status " + opened.status + " at " + pageUrl.split("?")[0]);

    for (let hop = 0; hop < 2; hop++) {
      const fromApi = await this.filemoonApi(pageUrl);
      if (fromApi.length > 0) return this.filemoonServer(fromApi, pageUrl);
      const packed = this.unpackPacked(html) + "\n" + html;
      const m3u8 = packed.match(/https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/i);
      if (m3u8) return this.filemoonServer([{ url: m3u8[0].replace(/\\\//g, "/"), type: "m3u8", quality: "auto", subtitles: [] }], pageUrl);
      const frame = html.match(/<iframe[^>]+src=["']([^"']+)["']/i);
      if (!frame) break;
      const next = new URL(frame[1].replace(/&amp;/g, "&"), pageUrl).toString();
      console.log(this.site + ": Filemoon player in iframe: " + next.split("?")[0]);
      res = await fetch(next, { headers: { "User-Agent": this.userAgent, "Referer": pageUrl } });
      html = await res.text();
      pageUrl = (res as any).url || next;
    }
    console.log(this.site + ": Filemoon page without a stream (length " + html.length + "): " + html.replace(/\s+/g, " ").slice(0, 300));
    throw new Error("Could not find a stream URL in the Filemoon page.");
  }

  filemoonServer(sources: VideoSource[], pageUrl: string): EpisodeServer {
    console.log(this.site + ": Filemoon " + sources.length + " source(s), type " + sources[0].type);
    return { server: "Filemoon", headers: { "Referer": pageUrl, "User-Agent": this.userAgent }, videoSources: sources };
  }

  /** The newer Filemoon player: /e/<id> or /d/<id> pages ask /api/videos/<id>. */
  async filemoonApi(pageUrl: string): Promise<VideoSource[]> {
    let url: URL;
    try {
      url = new URL(pageUrl);
    } catch (e) {
      return [];
    }
    const path = url.pathname.split("/");
    const id = path.length >= 3 && path[1].length === 1 && /^[A-Za-z0-9]+$/.test(path[2]) ? path[2] : "";
    if (!id) return [];
    try {
      const res = await fetch(`${url.origin}/api/videos/${id}`, { headers: { "User-Agent": this.userAgent, "Referer": pageUrl, "Accept": "application/json" } });
      if (!res.ok) return [];
      const answer = JSON.parse(await res.text());
      const text = answer && answer.playback ? this.decryptFilemoon(answer.playback) : "";
      if (!text) return [];
      const found: any[] = JSON.parse(text).sources || [];
      return found
        .filter((s: any) => s && typeof s.url === "string")
        .map((s: any, i: number) => ({
          url: s.url,
          type: /mpegurl/i.test(String(s.mime_type || "")) || /\.m3u8(\?|$)/i.test(s.url) ? "m3u8" : "mp4",
          quality: s.label ? String(s.label) : s.height ? s.height + "p" : "auto " + (i + 1),
          subtitles: [],
        } as VideoSource));
    } catch (e) {
      console.log(this.site + ": Filemoon api failed: " + e);
      return [];
    }
  }

  /**
   * The newer player's playback data: the AES key is the two key parts named
   * by "version" (the v-th and the (31-v)-th) or, without a usable version,
   * all parts in order; the payload is AES-GCM ciphertext with a 16-byte tag
   * at the end (not checked). GCM's keystream is AES(IV + counter), counters
   * starting at 2.
   */
  decryptFilemoon(playback: any): string {
    const parts: string[] = Array.isArray(playback.key_parts) ? playback.key_parts : [];
    if (parts.length === 0 || typeof playback.iv !== "string" || typeof playback.payload !== "string") return "";
    const v = Number(playback.version);
    const pair = v % 1 === 0 && v >= 1 && v <= 20 && v <= parts.length && 31 - v <= parts.length;
    const key = (pair ? [parts[v - 1], parts[30 - v]] : parts).map((p: string) => this.base64Hex(p)).join("");
    const iv = this.base64Hex(playback.iv);
    const sealed = this.base64Hex(playback.payload);
    if (iv.length !== 24 || sealed.length <= 32) return "";
    const cipher = sealed.slice(0, -32);
    const out: string[] = [];
    for (let at = 0, counter = 2; at < cipher.length; at += 32, counter++) {
      out.push(this.xorHex(cipher.slice(at, at + 32), this.aesBlock(key, iv + ("00000000" + counter.toString(16)).slice(-8))));
    }
    return CryptoJS.enc.Utf8.stringify(CryptoJS.enc.Hex.parse(out.join("")));
  }

  /** AES of one 16-byte block (hex in and out), using CryptoJS's AES-CBC on an empty message. */
  aesBlock(keyHex: string, blockHex: string): string {
    const padding = "10".repeat(16);
    const encrypted = CryptoJS.AES.encrypt("", CryptoJS.enc.Hex.parse(keyHex), { iv: CryptoJS.enc.Hex.parse(this.xorHex(blockHex, padding)) });
    return encrypted.toString(CryptoJS.enc.Hex).slice(0, 32);
  }

  xorHex(a: string, b: string): string {
    const bytes: string[] = [];
    for (let i = 0; i + 1 < a.length; i += 2) {
      const x = parseInt(a.substr(i, 2), 16) ^ parseInt(b.substr(i, 2), 16);
      bytes.push((x < 16 ? "0" : "") + x.toString(16));
    }
    return bytes.join("");
  }

  base64Hex(text: string): string {
    let value = String(text).split("-").join("+").split("_").join("/").replace(/\s+/g, "");
    while (value.length % 4 !== 0) value += "=";
    return CryptoJS.enc.Hex.stringify(CryptoJS.enc.Base64.parse(value));
  }

  /** Scripts packed with eval(function(p,a,c,k,e,d){...}), unpacked. */
  unpackPacked(html: string): string {
    const digits = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const packed = /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\(\s*'([\s\S]*?)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'([\s\S]*?)'\.split\('\|'\)/g;
    let out = "";
    let m: RegExpExecArray | null;
    while ((m = packed.exec(html)) !== null) {
      const code = m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
      const radix = parseInt(m[2], 10);
      const words = m[4].split("|");
      if (!radix || radix > 62) continue;
      const index = (word: string): number => {
        let n = 0;
        for (const ch of word) {
          const d = digits.indexOf(ch);
          if (d < 0 || d >= radix) return -1;
          n = n * radix + d;
        }
        return n;
      };
      out += code.replace(/\b\w+\b/g, (word: string) => {
        const i = index(word);
        return i >= 0 && i < words.length && words[i] ? words[i] : word;
      }) + "\n";
    }
    return out;
  }

  // ---------------------------------------------------------------- Doodstream

  /**
   * Doodstream: the embed page names a "/pass_md5/..." URL that answers the
   * file's base URL; the playable URL is that base + 10 random characters +
   * "?token=<last part of the pass_md5 path>&expiry=<now>".
   */
  async resolveDoodstream(target: string, referer: string): Promise<EpisodeServer> {
    const opened = await this.openHoster(target, referer);
    let res: any = { status: opened.status };
    let html = opened.html;
    let pageUrl: string = opened.url;
    console.log(this.site + ": Doodstream page at " + pageUrl.split("?")[0]);
    if (html.indexOf("/pass_md5/") === -1) {
      const next = this.findJsRedirect(html);
      if (next) {
        console.log(this.site + ": Doodstream forwards to " + next.split("?")[0]);
        res = await fetch(next, { headers: { "User-Agent": this.userAgent, "Referer": pageUrl } });
        html = await res.text();
        pageUrl = (res as any).url || next;
      }
    }
    const pass = html.match(/\/pass_md5\/[^'"\s<>]+/);
    if (!pass) {
      const title = (html.match(/<title>([\s\S]*?)<\/title>/i) || ["", ""])[1].trim();
      console.log(this.site + ": Doodstream page without pass_md5 (status " + res.status + ", title \"" + title + "\")");
      throw new Error(/not found|removed|deleted/i.test(title) ? "The Doodstream video was removed." : "Could not find the Doodstream stream.");
    }
    const origin = new URL(pageUrl).origin;
    const passRes = await fetch(origin + pass[0], { headers: { "User-Agent": this.userAgent, "Referer": pageUrl } });
    const base = String(await passRes.text()).trim();
    if (!/^https?:\/\//i.test(base)) throw new Error("Doodstream gave no file URL (status " + passRes.status + ").");
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let random = "";
    for (let i = 0; i < 10; i++) random += letters.charAt(Math.floor(Math.random() * letters.length));
    const url = `${base}${random}?token=${pass[0].split("/").pop() || ""}&expiry=${Date.now()}`;
    console.log(this.site + ": Doodstream file on " + new URL(url).origin);
    return {
      server: "Doodstream",
      headers: { "Referer": origin + "/", "User-Agent": this.userAgent },
      videoSources: [{ url, type: "mp4", quality: "auto", subtitles: [] }],
    };
  }

  // ----------------------------------------------------------------------- VOE

  async resolveVoe(target: string, referer: string): Promise<EpisodeServer> {
    const headers = (ref: string) => ({
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "User-Agent": this.userAgent,
      "Referer": ref,
    });

    // SerienStream's play-url leads to a VOE domain (domains rotate).
    const first = await fetch(target, { headers: headers(referer) });
    console.log(this.site + ": VOE step 1 status " + first.status + ", final url " + ((first as any).url || "(unknown)"));
    if (!first.ok) throw new Error("VOE request failed, status " + first.status);
    let html = await first.text();
    let finalUrl: string = (first as any).url || target;

    // VOE sometimes answers with a tiny page that redirects via JS. Follow it
    // (at most twice) until the JSON payload shows up.
    for (let hop = 0; hop < 2 && !this.voePayloadRe.test(html); hop++) {
      const next = this.findJsRedirect(html);
      if (!next) break;
      console.log(this.site + ": following VOE JS redirect to " + next.split("?")[0]);
      const res = await fetch(next, { headers: headers(finalUrl) });
      if (!res.ok) throw new Error("VOE redirect request failed, status " + res.status);
      html = await res.text();
      finalUrl = (res as any).url || next;
    }

    const sources = this.extractVoeSources(html);
    if (sources.length === 0) throw new Error("VOE stream data could not be decoded.");
    console.log(this.site + ": VOE decoded " + sources.length + " source(s), type " + sources[0].type);

    const streamHeaders = { "Referer": finalUrl, "User-Agent": this.userAgent };
    if (sources[0].type === "m3u8") sources[0].url = await this.voeSingleQuality(sources[0].url, streamHeaders);
    if (sources[0].type === "m3u8" && !(await this.hlsWorks(sources[0].url, streamHeaders))) {
      console.log(this.site + ": VOE stream doesn't answer right now, leaving VOE out for this episode");
      throw new Error("The VOE stream isn't available right now. Try another server.");
    }

    return {
      server: "VOE",
      headers: streamHeaders,
      videoSources: sources,
    };
  }

  /**
   * Opens a hoster link and follows its redirects one step at a time, so the
   * real address is known: Seanime's fetch doesn't report where an automatic
   * redirect ended up, and hosters (Doodstream's pass_md5, Filemoon's api)
   * need their own origin. Also follows a JavaScript redirect page once.
   */
  async openHoster(target: string, referer: string): Promise<{ url: string; html: string; status: number }> {
    let url = target, ref = referer, res: any = null;
    for (let hop = 0; hop < 6; hop++) {
      res = await fetch(url, { headers: { "User-Agent": this.userAgent, "Referer": ref }, redirect: "manual" } as any);
      const h = (res && res.headers) || {};
      const loc = (typeof h.get === "function" ? h.get("location") : h["Location"] || h["location"]) || "";
      if (res.status >= 300 && res.status < 400 && loc) {
        ref = url;
        url = new URL(loc, url).toString();
        continue;
      }
      break;
    }
    let html = await res.text();
    const js = html.length < 20000 ? this.findJsRedirect(html) : "";
    if (js && new URL(js, url).host !== new URL(url).host) {
      ref = url;
      url = new URL(js, url).toString();
      res = await fetch(url, { headers: { "User-Agent": this.userAgent, "Referer": ref } });
      html = await res.text();
    }
    return { url, html, status: res.status };
  }

  /**
   * VOE's playlist mixes two encodes (e.g. 720p + 480p, different frame rates) and takes the sound from the
   * second one; players also hop between the encodes at startup. VOE serves the same stream with just one
   * encode when asked for it ("_,n,l,.urlset" -> "_,n,.urlset"), so ask for the sharpest one only.
   * Anything unexpected keeps the original address.
   */
  async voeSingleQuality(url: string, headers: { [k: string]: string }): Promise<string> {
    const set = url.match(/_,([a-z0-9]+(?:,[a-z0-9]+)+),\.urlset\//i);
    if (!set) return url;
    try {
      const res = await fetch(url, { headers, timeout: 12 } as any);
      const text = await res.text();
      if (!res.ok || text.indexOf("#EXTM3U") === -1) return url;
      const lines = text.split("\n").map((l: string) => l.trim());
      let bestFile = 0;
      let bestHeight = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].indexOf("#EXT-X-STREAM-INF") !== 0) continue;
        const height = Number((lines[i].match(/RESOLUTION=\d+x(\d+)/) || [])[1] || 0);
        const file = Number(((lines[i + 1] || "").match(/index-f(\d+)-v/) || [])[1] || 0);
        if (file > 0 && height > bestHeight) {
          bestHeight = height;
          bestFile = file;
        }
      }
      const letters = set[1].split(",");
      if (bestFile < 1 || bestFile > letters.length || letters.length < 2) return url;
      const single = url.replace(set[0], "_," + letters[bestFile - 1] + ",.urlset/");
      const check = await fetch(single, { headers, timeout: 12 } as any);
      const body = await check.text();
      if (!check.ok || body.indexOf("#EXT-X-STREAM-INF") === -1) return url;
      console.log(this.site + ": VOE using the " + bestHeight + "p encode only");
      return single;
    } catch (e) {
      return url;
    }
  }

  /** Resolve a playlist entry against the playlist's address (absolute, root-relative or relative). */
  joinUrl(base: string, ref: string): string {
    if (/^https?:\/\//i.test(ref)) return ref;
    const origin = (base.match(/^(https?:\/\/[^\/?#]+)/i) || ["", ""])[1];
    if (ref.charAt(0) === "/") return ref.charAt(1) === "/" ? base.split(":")[0] + ":" + ref : origin + ref;
    const path = base.replace(/[?#].*$/, "");
    return path.slice(0, path.lastIndexOf("/") + 1) + ref;
  }

  /**
   * Checks that an HLS stream really answers before it's offered: the playlist
   * and its first variant must both be real playlists. VOE's CDN sometimes
   * hands out links whose playlists come back empty or as an error page;
   * those would only fail later in the player as an HLS error.
   */
  async hlsWorks(url: string, headers: { [k: string]: string }): Promise<boolean> {
    try {
      const master = await fetch(url, { headers, timeout: 12 } as any);
      const text = await master.text();
      if (!master.ok || text.indexOf("#EXTM3U") === -1) return false;
      const line = text.split("\n").map((l: string) => l.trim()).find((l: string) => l && l.charAt(0) !== "#");
      if (!line || !/\.m3u8/i.test(line)) return true; // media playlist already, or segments listed directly
      // Seanime's URL helper drops the folder for some CDN paths (e.g. VOE's "_,h,n,l,.urlset/"), so resolve by hand.
      // Only a clearly broken variant (a 4xx/5xx or a non-playlist answer) counts as "not working"; a failed request doesn't.
      let variant: any;
      try { variant = await fetch(this.joinUrl(url, line), { headers, timeout: 12 } as any) } catch (e) { return true }
      if (!variant.ok) return variant.status < 400;
      return (await variant.text()).indexOf("#EXTM3U") !== -1;
    } catch (e) {
      return false;
    }
  }

  /** Destination of a `location = "..."`, `location.replace("...")` style redirect, or "". */
  findJsRedirect(html: string): string {
    const m =
      html.match(/(?:window\.)?location(?:\.href)?\s*=\s*(["'])(https?:\/\/[^"']+)\1/i) ||
      html.match(/location\.(?:replace|assign)\(\s*(["'])(https?:\/\/[^"']+)\1\s*\)/i);
    return m ? m[2] : "";
  }

  extractVoeSources(html: string): VideoSource[] {
    const blob = html.match(this.voePayloadRe);
    if (!blob) {
      console.log(this.site + ": VOE payload not found (page length " + html.length + "): " + html.slice(0, 3000));
      throw new Error("VOE application/json payload not found.");
    }

    const parsed = JSON.parse(blob[1].trim());
    const packed = Array.isArray(parsed) ? parsed[0] : parsed;
    if (typeof packed !== "string" || !packed) {
      throw new Error("VOE payload was empty or had an unexpected format.");
    }

    const info = JSON.parse(this.unpackVoe(packed));
    if (typeof info?.source === "string" && info.source) {
      return [{ url: info.source, type: "m3u8", quality: "auto", subtitles: [] }];
    }
    if (typeof info?.direct_access_url === "string" && info.direct_access_url) {
      return [{ url: info.direct_access_url, type: "mp4", quality: "auto", subtitles: [] }];
    }
    return [];
  }

  /**
   * Decodes VOE's packed payload (the scheme changes every few months, so this
   * is the first place to look if VOE stops working):
   * ROT13 -> strip junk markers -> base64 -> reverse with -3 char shift -> base64 -> JSON
   */
  unpackVoe(packed: string): string {
    let text = String(packed).replace(/[a-zA-Z]/g, (ch: string) => {
      const base = ch <= "Z" ? 65 : 97;
      return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base);
    });

    for (const marker of ["@$", "^^", "~@", "%?", "*~", "!!", "#&"]) {
      text = text.split(marker).join("");
    }

    const shifted = CryptoJS.enc.Latin1.stringify(CryptoJS.enc.Base64.parse(this.padBase64(text)));
    let reversed = "";
    for (let i = shifted.length - 1; i >= 0; i--) {
      reversed += String.fromCharCode(shifted.charCodeAt(i) - 3);
    }
    return CryptoJS.enc.Utf8.stringify(CryptoJS.enc.Base64.parse(this.padBase64(reversed)));
  }

  /** URL-safe base64 -> standard base64 with padding. */
  padBase64(value: string): string {
    const standard = String(value).replace(/-/g, "+").replace(/_/g, "/");
    return standard + "===".slice((standard.length + 3) % 4);
  }
}
