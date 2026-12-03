"""Claude tags a song the way Last.fm listeners do, scored the way MuSe is (FR-3).

MuSe (Akiki & Burghardt, 2021) labels a song by looking up its Last.fm tags in
the Warriner et al. (2013) word list (about 14k English words rated 1-9 for
valence, arousal and dominance) and taking the average weighted by each tag's
Last.fm relevance (0-100). Here Claude plays the listeners: it hears about the
song through its lyrics and audio features and gives weighted mood tags, and
the same weighted average turns them into valence, arousal and dominance.

What goes in and out:
  - In: the cleaned lyric text (or none, for instrumentals) and the song's
    audio features. Title and artist are NOT sent, so Claude can't recall the
    song's real Last.fm tags, which are what MuSe is built from.
  - Out: a list of (tag, weight). Tags are single mood words, not lyric text
    (spec section 5).

Differences from MuSe: MuSe kept songs with at least one WordNet-Affect mood
tag and may have mapped non-mood tags that happen to be in Warriner (such as
"love" or "rock"). Claude is asked for mood tags only.

Network access is passed in (client) so the logic can be tested offline.
"""

import csv
import os

from pydantic import BaseModel

TAG_MODEL = os.environ.get("MUISO_LLM_MODEL", "claude-haiku-5-5")
TAG_PROMPT_VERSION = 1   # bump when SYSTEM changes, so cached tags are redone
MAX_TAGS = 12

# Public mirror of Warriner, Kuperman & Brysbaert (2013), Ratings_Warriner_et_al.csv.
WARRINER_URL = "https://raw.githubusercontent.com/JULIELab/XANEW/master/Ratings_Warriner_et_al.csv"

SYSTEM = """You tag songs the way listeners on Last.fm do, for a music-therapy playlist tool.

You get a song's lyrics (or a note that it is instrumental) and its audio features. Imagine many listeners hearing it and tagging how it feels. Give 5 to 10 mood tags, each with a weight from 1 to 100 for how many of those listeners would use it (100 = the most common tag, like Last.fm's tag relevance).

Rules for tags:
- Single common English words describing mood or feel, such as melancholy, sad, dreamy, calm, mellow, angry, aggressive, happy, uplifting, romantic, lonely, energetic, chill, dark, peaceful, nostalgic, sensual, playful, anxious, triumphant.
- No genres, instruments, artists, places or years.
- Judge the song as a whole: the sound and the lyrics together. An upbeat track with heartbroken lyrics can be both "upbeat" and "heartbroken".
- Never copy lines from the lyrics.

How to read the audio features (Spotify-style, 0 to 1 unless noted): energy = intensity and activity; valence = how musically positive it sounds; danceability; acousticness; instrumentalness; speechiness; loudness in dB (about -20 quiet to -4 loud); mode = major or minor; tempo in BPM."""


class Tag(BaseModel):
    tag: str
    weight: int


class SongTags(BaseModel):
    tags: list[Tag]


SCHEMA = {
    "type": "object",
    "properties": {
        "tags": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"tag": {"type": "string"}, "weight": {"type": "integer"}},
                "required": ["tag", "weight"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["tags"],
    "additionalProperties": False,
}

AUDIO_LABELS = [  # (key, label, decimals)
    ("bpm", "tempo (BPM)", 0), ("energy", "energy", 2), ("valence", "valence", 2),
    ("danceability", "danceability", 2), ("acousticness", "acousticness", 2),
    ("instrumentalness", "instrumentalness", 2), ("speechiness", "speechiness", 2),
    ("loudness", "loudness (dB)", 1),
]


def describe_audio(audio):
    """audio: dict of features (missing or None values are skipped) -> text lines."""
    lines = []
    for key, label, nd in AUDIO_LABELS:
        x = audio.get(key)
        if x is not None and x == x:   # skip None and NaN
            lines.append(f"{label}: {round(float(x), nd) if nd else round(float(x))}")
    mode = audio.get("mode")
    if mode is not None and mode == mode:
        lines.append(f"mode: {'major' if int(mode) == 1 else 'minor'}")
    return "\n".join(lines) or "not available"


def build_message(lyrics, audio):
    words = f"<lyrics>\n{lyrics}\n</lyrics>" if lyrics else "<lyrics>none: instrumental or no lyrics found</lyrics>"
    return f"{words}\n<audio_features>\n{describe_audio(audio)}\n</audio_features>"


def tag_song(client, lyrics, audio, model=TAG_MODEL):
    """Claude's weighted mood tags for one song: [(tag, weight), ...], or None
    if Claude declined or the reply couldn't be read."""
    response = client.beta.messages.create(
        model=model,
        max_tokens=4000,
        system=SYSTEM,
        messages=[{"role": "user", "content": build_message(lyrics, audio)}],
        output_config={"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
        # Retry a safety refusal on a fallback model; see tmr.llm_lyrics.
        betas=["server-side-fallback-2026-07-01"],
        extra_body={"fallbacks": "default"},
    )
    if response.stop_reason != "end_turn":
        return None
    reply = next((b.text for b in response.content if b.type == "text"), None)
    try:
        parsed = SongTags.model_validate_json(reply or "")
    except ValueError:
        return None
    out = []
    for t in parsed.tags[:MAX_TAGS]:
        word = " ".join(t.tag.lower().split())
        if word and t.weight > 0:
            out.append((word, min(int(t.weight), 100)))
    return out


# ---- Warriner lexicon and MuSe's weighted average ----

def load_warriner(path):
    """{word: (valence, arousal, dominance)} on Warriner's 1-9 scale."""
    with open(path, newline="", encoding="utf-8") as f:
        return {r["Word"].lower(): (float(r["V.Mean.Sum"]), float(r["A.Mean.Sum"]), float(r["D.Mean.Sum"]))
                for r in csv.DictReader(f)}


def _candidates(word):
    """The word, then simple base forms (Warriner lists lemmas): melancholic -> melancholy."""
    yield word
    for suffix, repl in (("ies", "y"), ("ic", "y"), ("s", ""), ("ness", ""), ("ful", ""), ("ly", ""),
                         ("ed", ""), ("ed", "e"), ("ing", ""), ("ing", "e"), ("y", "")):
        if word.endswith(suffix) and len(word) - len(suffix) >= 3:
            yield word[: len(word) - len(suffix)] + repl


def lookup(word, lexicon):
    """(matched_word, (v, a, d)) or None. Multi-word tags are not matched."""
    if " " in word:
        return None
    for w in _candidates(word.replace("-", "")):
        if w in lexicon:
            return w, lexicon[w]
    return None


def to_unit(x):
    """Warriner's 1-9 scale -> [-1, 1], the same rescaling the notebook uses for MuSe."""
    return max(-1.0, min(1.0, (x - 5) / 4))


def tag_vad(tags, lexicon):
    """MuSe's method: weighted average of the tags' Warriner ratings.
    Returns {tag_valence, tag_arousal, tag_dominance (in [-1, 1]), n_tags} or None
    if no tag is in the lexicon."""
    total, sums, n = 0.0, [0.0, 0.0, 0.0], 0
    for word, weight in tags:
        hit = lookup(word, lexicon)
        if hit is None:
            continue
        n += 1
        total += weight
        for i in range(3):
            sums[i] += weight * hit[1][i]
    if not total:
        return None
    v, a, d = (to_unit(s / total) for s in sums)
    return {"tag_valence": round(v, 3), "tag_arousal": round(a, 3), "tag_dominance": round(d, 3), "n_tags": n}


def top_tags(tags, n=3):
    """The n most-weighted tag words, for song explanations."""
    return [w for w, _ in sorted(tags, key=lambda t: -t[1])[:n]]
