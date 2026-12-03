"""Claude reads a song's lyrics and rates their mood (FR-3).

The DistilRoBERTa emotion classifier in tmr.lyrics was trained on tweets and
Reddit posts, not lyrics, so it misreads irony, metaphor and storytelling
(a cheerful-sounding breakup song comes out as "joy"). Claude reads the whole
lyric and rates what it actually means. Its ratings are extra inputs to the
learned mood model (tmr.mood_model); the classifier's scores stay in too.

What goes in and out:
  - In: the cleaned lyric text only. Title and artist are deliberately NOT sent,
    so Claude rates the words rather than recalling what it knows about a famous
    song (MuSe labels come from the same web tags, which would make the model
    look better than it is).
  - Out: llm_valence, llm_arousal (-1..1), a short theme in Claude's own words,
    and theme flags. No lyric text is returned, stored or logged (spec section
    5). The theme is checked so it can't quote the lyrics.

Network access is passed in (client) so the logic can be tested offline.
"""

import os
import re
import threading
import time

from pydantic import BaseModel

LLM_MODEL = os.environ.get("MUISO_LLM_MODEL", "claude-haiku-5-5")   # cheap; plenty for a short rating
PROMPT_VERSION = 1   # bump when SYSTEM changes, so cached scores are redone
MAX_THEME_CHARS = 60

SYSTEM = """You rate the emotional content of song lyrics for a music-therapy playlist tool.

Read the whole lyric and judge what it means, not just its surface words: notice irony, metaphor, narrative and who is speaking. A breakup song with upbeat words is still about loss. Rate the feeling the lyric expresses, on two independent scales:

valence, from -1 to 1: how pleasant the feeling is.
  -1 despair, grief, hatred · -0.5 sad, bitter, anxious · 0 neutral or mixed · 0.5 content, hopeful, fond · 1 joyful, euphoric
arousal, from -1 to 1: how much energy the feeling carries.
  -1 numb, exhausted, sleepy · -0.5 calm, wistful, tender · 0 moderate · 0.5 excited, restless, angry · 1 furious, ecstatic, panicked

Use the full range when the lyric is clear and stay near 0 when it is mixed.

theme: what the lyric is about, in at most 8 of your own words (for example "missing someone after a breakup"). Never quote the lyrics.
self_harm: true only if the lyric describes or encourages suicide or self-injury.
substance: true only if drug or alcohol use is a central theme."""


class LyricMood(BaseModel):
    valence: float
    arousal: float
    theme: str
    self_harm: bool
    substance: bool


# Structured output: Claude's reply is guaranteed to match this schema.
SCHEMA = {
    "type": "object",
    "properties": {
        "valence": {"type": "number"},
        "arousal": {"type": "number"},
        "theme": {"type": "string"},
        "self_harm": {"type": "boolean"},
        "substance": {"type": "boolean"},
    },
    "required": ["valence", "arousal", "theme", "self_harm", "substance"],
    "additionalProperties": False,
}


def make_client():
    """An Anthropic client if a key is configured, else None (LLM step skipped)."""
    if not os.environ.get("ANTHROPIC_API_KEY"):
        return None
    import anthropic
    return anthropic.Anthropic()


class ClaudeUnavailable(Exception):
    """Claude is switched off for now (out of credits, bad key, or rate limited)."""


def is_account_error(exc):
    """True for errors that will repeat on every call until someone acts: out of
    credits (400 "credit balance is too low" / 402), bad or revoked key (401, 403)."""
    status = getattr(exc, "status_code", None)
    if status in (401, 402, 403):
        return True
    return status == 400 and ("credit" in str(exc).lower() or "billing" in str(exc).lower())


class ClaudeBreaker:
    """Stops calling Claude for a while after an account error, so running out
    of credits doesn't make every song wait on (and fail) its own API call.
    While open, call() raises ClaudeUnavailable at once and the app falls back
    to the ridge model without Claude's inputs (tmr.mood_model.choose_model).
    After `cooldown` seconds it lets one call through to see if credits are back.
    Rate limits (429) open it for `rate_limit_cooldown` seconds only."""

    def __init__(self, cooldown=900, rate_limit_cooldown=30, clock=time.monotonic, log=print):
        self.cooldown, self.rate_limit_cooldown = cooldown, rate_limit_cooldown
        self._clock, self._log = clock, log
        self._lock = threading.Lock()
        self._open_until = 0.0

    @property
    def available(self):
        with self._lock:
            return self._clock() >= self._open_until

    def _trip(self, seconds, why):
        with self._lock:
            already = self._clock() < self._open_until
            self._open_until = max(self._open_until, self._clock() + seconds)
        if not already:
            self._log(f"Claude unavailable ({why}); using the ridge model without Claude for {seconds:.0f}s")

    def call(self, fn, *args, **kwargs):
        if not self.available:
            raise ClaudeUnavailable()
        try:
            return fn(*args, **kwargs)
        except Exception as exc:
            if is_account_error(exc):
                self._trip(self.cooldown, f"{getattr(exc, 'status_code', '?')}: out of credits or bad key")
                raise ClaudeUnavailable() from exc
            if getattr(exc, "status_code", None) == 429:
                self._trip(self.rate_limit_cooldown, "rate limited")
                raise ClaudeUnavailable() from exc
            raise


def _clamp(x):
    return max(-1.0, min(1.0, float(x)))


def _quotes_lyrics(theme, text, n=4):
    """True if the theme repeats any n consecutive words of the lyric."""
    words = re.findall(r"[a-z']+", theme.lower())
    lyric = " " + " ".join(re.findall(r"[a-z']+", text.lower())) + " "
    return any(f" {' '.join(words[i:i + n])} " in lyric for i in range(len(words) - n + 1))


def safe_theme(theme, text):
    theme = " ".join(str(theme).split())
    if len(theme) > MAX_THEME_CHARS:   # cut at a word boundary, never mid-word
        cut = theme[:MAX_THEME_CHARS + 1]
        theme = (cut.rsplit(" ", 1)[0] if " " in cut else cut[:MAX_THEME_CHARS]).rstrip(" ,;:-")
    return "" if not theme or _quotes_lyrics(theme, text) else theme


def score_lyrics_llm(client, text, model=LLM_MODEL):
    """Rate one cleaned lyric. Returns a dict with no lyric text, or None if
    Claude declined (refusal) or the reply couldn't be read:
        llm_valence, llm_arousal (-1..1), lyric_theme (str), llm_flags (comma-separated)
    """
    response = client.beta.messages.create(
        model=model,
        max_tokens=4000,
        system=SYSTEM,
        messages=[{"role": "user", "content": f"<lyrics>\n{text}\n</lyrics>"}],
        # effort low: a short rating task; more thinking doesn't help.
        output_config={"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
        # On a safety refusal (lyrics can be violent or explicit), the API retries
        # on a fallback model in the same call. The installed SDK predates the
        # `fallbacks` argument, so it goes in the body.
        betas=["server-side-fallback-2026-07-01"],
        extra_body={"fallbacks": "default"},
    )
    if response.stop_reason != "end_turn":   # refusal, or cut off at max_tokens
        return None
    reply = next((b.text for b in response.content if b.type == "text"), None)
    try:
        m = LyricMood.model_validate_json(reply or "")
    except ValueError:
        return None
    flags = [name for name, on in (("self_harm", m.self_harm), ("substance", m.substance)) if on]
    return {
        "llm_valence": round(_clamp(m.valence), 3),
        "llm_arousal": round(_clamp(m.arousal), 3),
        "lyric_theme": safe_theme(m.theme, text),
        "llm_flags": ",".join(flags),
    }


def merge_flags(*flag_strings):
    """Union of comma-separated flag lists, in a stable order."""
    seen = []
    for s in flag_strings:
        for f in (s or "").split(","):
            if f and f not in seen:
                seen.append(f)
    return ",".join(sorted(seen))
