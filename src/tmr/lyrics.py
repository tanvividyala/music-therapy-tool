"""Lyric scores for any song, live (FR-3). Same method as notebooks/01_build_catalog.ipynb.

Turns a song's lyrics into lyric_valence / lyric_arousal (via an emotion
classifier) and theme flags. Lyric text only ever lives in local variables:
nothing here writes it to disk, logs it or returns it (spec section 5,
"Never store lyric text").

Network and model access are passed in (genius, classify) so the logic can be
tested without either.
"""

import re
from difflib import SequenceMatcher

from tmr.llm_lyrics import merge_flags

MATCH_THRESHOLD = 0.80  # min title AND artist similarity to accept a Genius hit
MIN_LYRIC_WORDS = 20    # fewer words after cleaning -> treat as instrumental
EMOTION_MODEL = "j-hartmann/emotion-english-distilroberta-base"

EMOTION_VA = {  # (valence, arousal) for each classifier label
    "joy": (0.8, 0.5),
    "surprise": (0.3, 0.7),
    "neutral": (0.0, 0.0),
    "sadness": (-0.7, -0.4),
    "fear": (-0.6, 0.6),
    "anger": (-0.6, 0.8),
    "disgust": (-0.7, 0.3),
}
EMOTIONS = list(EMOTION_VA)

FLAG_PATTERNS = {
    "self_harm": [r"\bkill(ing)? myself\b", r"\bsuicid\w*", r"\bcut(ting)? myself\b",
                  r"\bwant(ed)? to die\b", r"\bend it all\b", r"\bslit (my|your) wrists?\b"],
    "substance": [r"\bcocaine\b", r"\bheroin\b", r"\boverdos\w*", r"\bxanax\b",
                  r"\bmolly\b", r"\bpercocets?\b", r"\bget(ting)? high\b", r"\bdrunk\b"],
}


def norm(s):
    s = str(s).lower()
    s = re.sub(r"\(.*?\)|\[.*?\]", " ", s)          # (feat. X), [Remastered]
    s = re.sub(r"\b(feat|ft|featuring)\b.*", " ", s)
    s = re.sub(r"[^a-z0-9 ]+", " ", s)
    return " ".join(s.split())


def similarity(a, b):
    return SequenceMatcher(None, norm(a), norm(b)).ratio()


def clean_lyrics(text):
    """Strip Genius page furniture (header, Embed, ads, [Chorus] tags)."""
    lines = text.splitlines()
    if lines and ("Contributor" in lines[0] or lines[0].rstrip().endswith("Lyrics")):
        lines = lines[1:]
    text = "\n".join(lines)
    text = re.sub(r"\d*Embed\s*$", "", text.strip())
    text = re.sub(r"You might also like", " ", text)
    text = re.sub(r"See .{0,60} LiveGet tickets as low as \$\d+", " ", text)
    text = re.sub(r"\[.*?\]", " ", text)
    return "\n".join(line.strip() for line in text.splitlines() if line.strip())


def chunks(text, n_words=200):
    words = text.split()
    return [" ".join(words[i:i + n_words]) for i in range(0, len(words), n_words)] or [""]


def lyric_va(probs):
    """probs: {emotion: probability}. Returns (valence, arousal) in [-1, 1]."""
    v = sum(probs.get(e, 0.0) * EMOTION_VA[e][0] for e in EMOTIONS)
    a = sum(probs.get(e, 0.0) * EMOTION_VA[e][1] for e in EMOTIONS)
    return max(-1.0, min(1.0, v)), max(-1.0, min(1.0, a))


def theme_flags(text):
    t = text.lower()
    return ",".join(name for name, pats in FLAG_PATTERNS.items() if any(re.search(p, t) for p in pats))


def base_title(title):
    """Drop a Spotify-style suffix: "Song - Remastered 2011", "Song - from Some Film" -> "Song"."""
    return re.split(r"\s+-\s+", str(title), maxsplit=1)[0]


def search_title(title):
    """Title for the Genius search: no suffix, (feat. X) or [tags], which pull in
    translations and remixes instead of the song."""
    t = re.sub(r"\(.*?\)|\[.*?\]", " ", base_title(title))
    t = re.sub(r"\b(feat|ft|featuring)\b.*", " ", t, flags=re.I)
    return " ".join(t.split()) or str(title)


def artist_names(artist):
    """Ways to read a Spotify artist field, which joins every credited artist
    with ", ": the whole string, and each run of names from the start, so
    "A$AP Rocky, Brent Faiyaz" also gives "A$AP Rocky", and a name that itself
    contains a comma ("Tyler, The Creator") is kept whole."""
    parts = [p.strip() for p in str(artist).split(",") if p.strip()]
    names = [", ".join(parts[:i]) for i in range(1, len(parts) + 1)]
    return names[::-1] or [str(artist)]


def title_similarity(a, b):
    """Like similarity, but "Les" also matches "L.E.S." (punctuation and spaces ignored)."""
    compact = lambda s: norm(s).replace(" ", "")  # noqa: E731
    return max(similarity(a, b), SequenceMatcher(None, compact(a), compact(b)).ratio())


def best_hit(genius, title, artist):
    """The Genius search hit whose title AND artist best match, or None.
    Genius lists only the main artist, so a featured artist on Spotify
    shouldn't count against the match. Ties (the song and its "Spanish
    version", which normalise to the same title) go to the closer raw title."""
    short = search_title(title)
    names = artist_names(artist)
    hits = genius.search_songs(f"{short} {names[-1]}").get("hits", [])
    best = None
    for h in hits[:10]:
        res = h["result"]
        found = res.get("title", "")
        ts = max(title_similarity(t, found) for t in {title, short})
        main = (res.get("primary_artist") or {}).get("name", "")
        ars = max(similarity(a, main) for a in names)
        rank = (min(ts, ars), SequenceMatcher(None, short.lower(), found.lower()).ratio())
        if best is None or rank > best[0]:
            best = (rank, res)
    return (best[0][0], best[1]) if best else None


# Very common English words. Short, repetitive lyrics fool language detection
# ("Hypnosis" by Raveena reads as French), so a lyric whose words are mostly
# these counts as English whatever the detector says.
ENGLISH_WORDS = set("""
the a an and or but i you he she it we they me my your his her our their this that
is are was were be been am do does did have has had will would can could should not no
to of in on at for with from by up down out over so if when what where why how all just
like love know want need feel get got go going come make take see say said time one now
""".split())


def looks_english(text, detect=None, min_share=0.25):
    """True if the lyric is English: mostly common English words, or the
    language detector (detect(text) -> code) says "en"."""
    words = re.findall(r"[a-z']+", text.lower())
    if words and sum(w in ENGLISH_WORDS for w in words) / len(words) >= min_share:
        return True
    try:
        return detect is not None and detect(text) == "en"
    except Exception:
        return False


def find_lyrics(genius, title, artist, is_english=lambda text: True):
    """(status, text): the song's cleaned English lyric, or (status, None).
    status: not_found | rejected_match | instrumental | non_english | scored.
    The text is for the caller to use in memory only; never store it."""
    best = best_hit(genius, title, artist)
    if best is None:
        return "not_found", None
    score, res = best
    if score < MATCH_THRESHOLD:
        return "rejected_match", None
    if res.get("instrumental"):
        return "instrumental", None
    raw = genius.lyrics(song_url=res["url"], remove_section_headers=True)
    text = clean_lyrics(raw) if raw else ""
    if len(text.split()) < MIN_LYRIC_WORDS:
        return "instrumental", None
    if not is_english(text):
        return "non_english", None
    return "scored", text


def score_song(genius, classify, title, artist, is_english=lambda text: True, llm=None, keep_text=None):
    """Score one song. Returns a dict with NO lyric text:
        status: not_found | rejected_match | instrumental | non_english | scored
        when scored: lyric_valence, lyric_arousal, emotions ({emotion: prob}), flags (str),
        and, if llm is given and answers, llm_valence, llm_arousal, lyric_theme
        (and mood_tags, a list of words, if llm returns them).
        If llm raises (API down, out of credits), llm_missing is True: the
        classifier's scores are kept and the caller may retry Claude later.
    classify(list_of_chunks) -> list of {emotion: probability}, one per chunk.
    llm(text) -> dict from tmr.llm_lyrics.score_lyrics_llm, or None.
    keep_text(text): optional; receives the cleaned lyric so the live service can
    hold it in memory for the playlist check (tmr.llm_verify). Never stored.
    """
    status, text = find_lyrics(genius, title, artist, is_english)
    if text is None:
        return {"status": status}
    if keep_text is not None:
        keep_text(text)

    per_chunk = classify(chunks(text))
    probs = {e: sum(p.get(e, 0.0) for p in per_chunk) / len(per_chunk) for e in EMOTIONS}
    v, a = lyric_va(probs)
    out = {"status": "scored", "lyric_valence": round(v, 3), "lyric_arousal": round(a, 3),
           "emotions": {e: round(p, 4) for e, p in probs.items()}, "flags": theme_flags(text)}
    if llm is not None:
        try:
            judged = llm(text)
        except Exception:
            judged = None   # API down, out of credits or rate limited: keep the classifier's scores
            out["llm_missing"] = True
        if judged:
            out.update({k: judged[k] for k in ("llm_valence", "llm_arousal", "lyric_theme")})
            if judged.get("mood_tags"):
                out["mood_tags"] = judged["mood_tags"]
            out["flags"] = merge_flags(out["flags"], judged.get("llm_flags"))
    return out
