'use strict';

/* What the Bulk Align Subtitles view decides: which audio track each video is
 * listened to on, and which status a finished video gets.
 *
 * Pure, so `test/align-view.test.js` can cover it. Loaded twice: by aligner.html
 * as a plain script (`window.alignView`), and by the main process with require().
 */

(function define(root) {
  /* The site's languages, by the code whisper and the containers use. */
  const LANGUAGES = [
    ['ja', 'Japanese'], ['zh', 'Mandarin'], ['ko', 'Korean'], ['es', 'Spanish'],
    ['fr', 'French'], ['de', 'German'], ['it', 'Italian'], ['pt', 'Portuguese'],
    ['ru', 'Russian'], ['hi', 'Hindi'], ['en', 'English'],
  ].map(([code, name]) => ({ code, name }));

  function languageCode(name) {
    return LANGUAGES.find((language) => language.name === name)?.code || null;
  }

  function languageName(code) {
    const known = LANGUAGES.find((language) => language.code === code);
    if (known) return known.name;
    try {
      return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code;
    } catch {
      return code;
    }
  }

  const count = (n) => `${n} video${n === 1 ? '' : 's'}`;
  const all = (n) => (n === 1 ? 'your video' : `all ${count(n)}`);

  const CHANNELS = { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' };
  function format(track) {
    const channels = CHANNELS[track.channels] || (track.channels ? `${track.channels} channels` : '');
    return [(track.codec || '').toUpperCase(), channels].filter(Boolean).join(' ');
  }
  const trackLabel = (track) =>
    track.lang ? `${track.ordinal} · ${languageName(track.lang)}` : `Track ${track.ordinal}`;

  const ofLanguage = (file, lang) => file.tracks.find((track) => track.lang === lang)?.ordinal || null;

  /* "Track 2 in 10 videos, track 1 in 2 videos" */
  function describePositions(ordinals) {
    const groups = new Map();
    for (const ordinal of ordinals) groups.set(ordinal, (groups.get(ordinal) || 0) + 1);
    if (groups.size === 1) return `Track ${ordinals[0]} in ${all(ordinals.length)}`;
    const text = [...groups]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([ordinal, n]) => `track ${ordinal} in ${count(n)}`)
      .join(', ');
    return text[0].toUpperCase() + text.slice(1);
  }

  /**
   * Which audio track every video is listened to on, and how the row says so.
   *
   * The answer is a track per video rather than one position for the folder, so
   * what the window shows is what the worker does: a season put together from two
   * releases has its tracks in two orders.
   *
   * @param {{video: string, tracks: object[]}[]} files from the worker's probe
   * @param {string} lang the spoken language's code
   * @param {string} [pick] an option's `value`, or '' to go by language
   * @returns {null | {tracks: object, value: string, label: string, hint: string,
   *   warn: boolean, needsChoice: boolean, options: object[]}} null with no audio
   */
  function audioPlan(files, lang, pick = '') {
    const heard = files.filter((file) => file.tracks.length);
    if (!heard.length) return null;
    const name = languageName(lang);
    const layout = (file) => file.tracks.map((track) => track.lang || '').join();
    const uniform = heard.every((file) => layout(file) === layout(heard[0]));

    const options = [];
    const auto = ofLanguage(heard[0], lang);
    if (uniform) {
      for (const track of heard[0].tracks) {
        options.push({
          value: `track:${track.ordinal}`,
          label: trackLabel(track),
          hint: [
            format(track),
            track.title,
            track.default && heard[0].tracks.length > 1 ? 'the video’s own default' : '',
            track.ordinal === auto ? 'matches your language' : '',
          ].filter(Boolean).join(' · '),
        });
      }
    } else {
      const having = (code) => heard.map((file) => ofLanguage(file, code)).filter(Boolean);
      const codes = [...new Set(heard.flatMap((file) => file.tracks.map((track) => track.lang)))]
        .filter(Boolean)
        .sort((a, b) => having(b).length - having(a).length);
      for (const code of codes) {
        options.push({
          value: `lang:${code}`,
          label: languageName(code),
          hint: describePositions(having(code)),
        });
      }
      /* By position too, for tracks nobody labelled. */
      const most = Math.max(...heard.map((file) => file.tracks.length));
      for (let n = 1; n <= most; n += 1) {
        const holding = heard.filter((file) => file.tracks.length >= n).length;
        options.push({ value: `track:${n}`, label: `Track ${n}`, hint: `In ${count(holding)}` });
      }
    }

    const chosen = options.some((option) => option.value === pick) ? pick : '';
    const [kind, arg] = chosen.split(':');
    const wanted = (file) => {
      if (kind === 'lang') return ofLanguage(file, arg);
      if (kind === 'track') return file.tracks.length >= Number(arg) ? Number(arg) : null;
      return ofLanguage(file, lang);
    };
    const missing = heard.filter((file) => !wanted(file));
    const fallback = (file) => ofLanguage(file, lang) || 1;
    const ordinals = heard.map((file) => wanted(file) || fallback(file));
    const tracks = Object.fromEntries(heard.map((file, i) => [file.video, ordinals[i]]));

    /* Going by language, a lone unlabelled track is not in doubt: it is the only
       thing there is to listen to. */
    const doubtful = chosen
      ? missing
      : missing.filter((file) => file.tracks.length > 1 || file.tracks[0].lang);
    const needsChoice =
      !chosen && missing.length === heard.length && heard.some((file) => file.tracks.length > 1);

    let hint;
    if (needsChoice) {
      hint = `No track is labelled ${name}. Choose one.`;
    } else if (doubtful.length && !chosen) {
      const who = doubtful.length === heard.length ? 'No video has' : `${count(doubtful.length)} ha${doubtful.length === 1 ? 's' : 've'} no`;
      hint = doubtful.length === heard.length
        ? `${who} a track labelled ${name}. Using track 1.`
        : `${who} track labelled ${name}. Using track 1 there.`;
    } else if (doubtful.length) {
      hint = `${describePositions(ordinals)}. Not every video has your choice.`;
    } else if (heard.every((file) => file.tracks.length === 1)) {
      hint = `The only track in ${all(heard.length)}`;
    } else if (uniform) {
      hint = `Track ${ordinals[0]} of ${heard[0].tracks.length} in ${all(heard.length)}`;
    } else {
      hint = describePositions(ordinals);
    }

    let value = chosen;
    if (!value && !needsChoice) {
      value = uniform ? `track:${ordinals[0]}` : `lang:${lang}`;
      if (!options.some((option) => option.value === value)) value = 'track:1';
    }
    return {
      tracks,
      value,
      label: needsChoice ? 'Choose track' : options.find((option) => option.value === value).label,
      hint,
      warn: doubtful.length > 0,
      needsChoice,
      options,
    };
  }

  /**
   * The status of one video, from what the worker said about it. Null while
   * there is nothing to say yet.
   *
   * Red is "nothing was saved", yellow is "saved, but have a look", green is the
   * rest. The thresholds are the worker's (`accept` and `is_confident` in
   * align_subs.py); none are written here.
   *
   * @param {{match?: object, done?: object}} row its `match` and `video-done`
   */
  function verdict({ match, done }) {
    const scores = [];
    if (match && Number.isFinite(match.percent)) {
      scores.push(`${match.percent}% match`);
      if (Number.isFinite(match.runnerUp)) scores.push(`Next best file: ${match.runnerUp}%`);
    }
    const bad = (detail) => ({ kind: 'bad', detail, scores });
    if (done && done.status === 'failed') return bad(`Failed: ${done.reason || 'see the log'}`);
    if (match && !match.sub) return bad('No subtitle file matched, so it was skipped');
    if (!done) return null;
    const notes = [];
    if (match && !match.confident) notes.push('weaker match');
    if (done.status === 'partial') notes.push('a timing method failed');
    return {
      kind: notes.length ? 'check' : 'good',
      detail: [done.sub || (match && match.sub), ...notes].filter(Boolean).join(' · '),
      scores,
    };
  }

  const api = { LANGUAGES, languageCode, languageName, audioPlan, verdict, count };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.alignView = api;
})(typeof window !== 'undefined' ? window : globalThis);
