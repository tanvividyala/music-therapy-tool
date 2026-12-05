"""Claude checks a finished playlist in one call (FR-3, NFR-1).

The ridge model places songs on the mood grid and the planner orders them
(iso principle). Ridge and the DistilRoBERTa classifier miss what a lyric is
actually about, so before the playlist is shown, Claude reads all of it at once
and, for each song:
  - gives up to 3 mood tags (shown above the song's explanation) and a short theme;
  - flags self-harm or substance themes;
  - says whether the song fits its stage of the session (match, shift, settle)
    for the user's goal. Songs that clearly don't are swapped out by the app,
    which re-runs the planner without them, so ordering and session length
    still follow FR-3 and NFR-5.

One call per playlist replaces the two calls per song the live lyrics service
used to make, so Claude's cost no longer grows with the size of the user's
library.

What goes in and out (same rules as tmr.llm_lyrics):
  - In: each song's stage, planned mood point, audio features and cleaned
    lyric (cut to MAX_WORDS). Title and artist are NOT sent.
  - Out: a fixed JSON shape. No lyric text comes back; themes that quote the
    lyric are dropped (tmr.llm_lyrics.safe_theme).

Network access is passed in (client) so the logic can be tested offline.
"""

import os

from pydantic import BaseModel

from tmr.llm_lyrics import safe_theme
from tmr.llm_tags import describe_audio

VERIFY_MODEL = os.environ.get("MUISO_LLM_MODEL", "claude-haiku-5-5")
MAX_WORDS = 250     # per lyric: enough to read its theme, keeps one call small and fast
MAX_TAGS = 3
TIMEOUT_S = 25      # the app gives up sooner if its 60 s budget (NFR-1) is nearly spent

SYSTEM = """You check playlists for a music-therapy playlist tool, before the listener sees them.

The playlist follows the iso principle: it starts with music matching how the listener feels now and moves step by step toward their goal mood. Each song has a stage:
- match: meets the listener where they are. Songs that mirror a negative starting mood (sad, anxious, restless) are expected here.
- shift: carries the mood from the start toward the goal.
- settle: sits at the goal mood.

For every song you get its stage, the mood the tool estimated for it (valence = pleasantness, arousal = energy, both -1 to 1), its audio features, and its lyrics (or a note that it has none). Titles and artists are hidden on purpose; judge only what you are given.

For each song return:
- index: the song's number.
- tags: up to 3 single common English mood words for how the song feels as a whole (sound and lyrics), such as calm, melancholy, dreamy, hopeful, tender, restless, angry, uplifting, nostalgic. No genres or instruments.
- theme: what the lyric is about in at most 8 of your own words, or "" if there are no lyrics. Never quote the lyrics.
- self_harm: true only if the lyric describes or encourages suicide or self-injury.
- substance: true only if drug or alcohol use is a central theme.
- fits: false only when the song clearly works against its stage for this goal. Examples: violent, aggressive or panicked lyrics in a calm or sleep session's shift or settle stage; a party anthem at the end of a sleep session; lyrics of despair in an uplift session's settle stage. Do not judge musical taste or quality. When unsure, say true. Usually most songs fit.
- reason: when fits is false, a short reason in your own words (at most 12 words); otherwise ""."""

SCHEMA = {
    "type": "object",
    "properties": {
        "songs": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "index": {"type": "integer"},
                    "tags": {"type": "array", "items": {"type": "string"}},
                    "theme": {"type": "string"},
                    "self_harm": {"type": "boolean"},
                    "substance": {"type": "boolean"},
                    "fits": {"type": "boolean"},
                    "reason": {"type": "string"},
                },
                "required": ["index", "tags", "theme", "self_harm", "substance", "fits", "reason"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["songs"],
    "additionalProperties": False,
}


class Verdict(BaseModel):
    index: int
    tags: list[str]
    theme: str
    self_harm: bool
    substance: bool
    fits: bool
    reason: str


class Verdicts(BaseModel):
    songs: list[Verdict]


def _point(mood):
    try:
        v, a = (round(float(x), 2) for x in mood)
        return f"valence {v}, arousal {a}"
    except (TypeError, ValueError):
        return "unknown"


def build_message(goal, songs):
    """goal: {"name", "start", "end"} with start/end as text labels.
    songs: [{"stage", "mood"?, "audio"?, "lyrics"?}] in playlist order."""
    parts = [f"<goal>{goal.get('name', '')}: from \"{goal.get('start', '')}\" to \"{goal.get('end', '')}\"</goal>"]
    for i, s in enumerate(songs):
        text = " ".join((s.get("lyrics") or "").split()[:MAX_WORDS])
        words = f"<lyrics>\n{text}\n</lyrics>" if text else "<lyrics>none: instrumental or not found</lyrics>"
        parts.append(
            f"<song index=\"{i}\">\nstage: {s.get('stage', '')}\nestimated mood: {_point(s.get('mood'))}\n"
            f"<audio_features>\n{describe_audio(s.get('audio') or {})}\n</audio_features>\n{words}\n</song>"
        )
    return "\n\n".join(parts)


def _tags(raw):
    out = []
    for t in raw:
        word = " ".join(str(t).lower().split())
        if word and " " not in word and len(word) <= 20 and word not in out:
            out.append(word)
    return out[:MAX_TAGS]


def verify_playlist(client, goal, songs, model=VERIFY_MODEL):
    """Check a playlist with one Claude call. Returns a list the length of
    songs, each None (no verdict) or a dict with NO lyric text:
        fits (bool), reason (str), mood_tags (list), lyric_theme (str), flags (str)
    Returns None if Claude declined or the reply couldn't be read."""
    if not songs:
        return []
    response = client.beta.messages.create(
        model=model,
        max_tokens=8000,
        system=SYSTEM,
        messages=[{"role": "user", "content": build_message(goal, songs)}],
        output_config={"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
        # Retry a safety refusal on a fallback model; see tmr.llm_lyrics.
        betas=["server-side-fallback-2026-07-01"],
        extra_body={"fallbacks": "default"},
        timeout=TIMEOUT_S,
    )
    if response.stop_reason != "end_turn":
        return None
    reply = next((b.text for b in response.content if b.type == "text"), None)
    try:
        parsed = Verdicts.model_validate_json(reply or "")
    except ValueError:
        return None
    out = [None] * len(songs)
    for v in parsed.songs:
        if not 0 <= v.index < len(songs) or out[v.index] is not None:
            continue
        lyric = songs[v.index].get("lyrics") or ""
        flags = [name for name, on in (("self_harm", v.self_harm), ("substance", v.substance)) if on]
        out[v.index] = {
            # A self-harm theme never stays in a playlist, whatever Claude says about fit.
            "fits": bool(v.fits) and not v.self_harm,
            "reason": safe_theme(v.reason, lyric) if not v.fits else "",
            "mood_tags": _tags(v.tags),
            "lyric_theme": safe_theme(v.theme, lyric) if lyric else "",
            "flags": ",".join(flags),
        }
    return out
