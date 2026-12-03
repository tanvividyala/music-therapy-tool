"""Live lyric scores (FR-3): same method as the notebook, and no lyric text out (spec section 5)."""

from tmr.lyrics import MATCH_THRESHOLD, best_hit, clean_lyrics, lyric_va, score_song, similarity, theme_flags

SAD = "I am alone and crying tonight " * 10   # 60 words, made up (not real lyrics)


class FakeGenius:
    def __init__(self, hits, text=SAD):
        self.hits, self.text = hits, text

    def search_songs(self, q):
        return {"hits": [{"result": h} for h in self.hits]}

    def lyrics(self, song_url, remove_section_headers=True):
        return self.text


HIT = {"title": "Quiet Song", "primary_artist": {"name": "Some Band"}, "url": "https://genius.com/x"}


def sad_classifier(chunks):
    return [{"sadness": 0.9, "neutral": 0.1} for _ in chunks]


def test_lyric_va_maps_emotions_to_mood():
    v, a = lyric_va({"joy": 1.0})
    assert v > 0 and a > 0
    v, a = lyric_va({"sadness": 1.0})
    assert v < 0 and a < 0


def test_clean_lyrics_strips_genius_furniture():
    raw = "12 ContributorsSong Lyrics\n[Chorus]\nhello there\nYou might also like\nworld 3Embed"
    assert clean_lyrics(raw) == "hello there\nworld"


def test_similarity_ignores_features_and_case():
    assert similarity("Song (feat. X)", "song") == 1.0


def test_theme_flags():
    assert theme_flags("I want to die") == "self_harm"
    assert theme_flags("sunny day") == ""


def test_scored_song_returns_scores_and_no_text():
    out = score_song(FakeGenius([HIT]), sad_classifier, "Quiet Song", "Some Band")
    assert out["status"] == "scored"
    assert out["lyric_valence"] < 0
    assert "alone" not in repr(out)   # no lyric text leaves the function


def test_poor_match_is_rejected():
    out = score_song(FakeGenius([{**HIT, "title": "Totally Different"}]), sad_classifier, "Quiet Song", "Some Band")
    assert out == {"status": "rejected_match"}


def test_short_lyrics_count_as_instrumental():
    out = score_song(FakeGenius([HIT], text="la la"), sad_classifier, "Quiet Song", "Some Band")
    assert out == {"status": "instrumental"}


def test_non_english_is_skipped():
    out = score_song(FakeGenius([HIT]), sad_classifier, "Quiet Song", "Some Band", is_english=lambda t: False)
    assert out == {"status": "non_english"}


def test_not_found():
    assert score_song(FakeGenius([]), sad_classifier, "x", "y") == {"status": "not_found"}


def test_scored_song_includes_emotion_probabilities():
    out = score_song(FakeGenius([HIT]), sad_classifier, "Quiet Song", "Some Band")
    assert out["emotions"]["sadness"] == 0.9


def test_claude_scores_and_flags_are_merged_in():
    llm = lambda text: {"llm_valence": -0.8, "llm_arousal": -0.5, "lyric_theme": "being alone at night",  # noqa: E731
                        "llm_flags": "substance"}
    out = score_song(FakeGenius([HIT]), sad_classifier, "Quiet Song", "Some Band", llm=llm)
    assert (out["llm_valence"], out["llm_arousal"], out["lyric_theme"]) == (-0.8, -0.5, "being alone at night")
    assert out["flags"] == "substance"
    assert "llm_flags" not in out
    assert "mood_tags" not in out   # only when Claude returns tags
    tagged = lambda text: {**llm(text), "mood_tags": ["lonely", "calm"]}  # noqa: E731
    assert score_song(FakeGenius([HIT]), sad_classifier, "Quiet Song", "Some Band", llm=tagged)["mood_tags"] == ["lonely", "calm"]


def test_claude_failure_keeps_the_classifier_scores():
    def broken(text):
        raise RuntimeError("API down")
    out = score_song(FakeGenius([HIT]), sad_classifier, "Quiet Song", "Some Band", llm=broken)
    assert out["status"] == "scored" and "llm_valence" not in out
    assert out["llm_missing"] is True   # retried once Claude is back
    out = score_song(FakeGenius([HIT]), sad_classifier, "Quiet Song", "Some Band", llm=lambda t: None)   # refusal
    assert out["status"] == "scored" and "llm_valence" not in out
    assert "llm_missing" not in out     # a refusal is final


def test_featured_artists_and_title_suffixes_still_match():
    # Spotify joins every credited artist; Genius lists only the main one.
    hit = {"title": "STAY HERE 4 LIFE", "primary_artist": {"name": "A$AP Rocky"}, "url": "u"}
    score, _ = best_hit(FakeGenius([hit]), "STAY HERE 4 LIFE (feat. Brent Faiyaz)", "A$AP Rocky, Brent Faiyaz")
    assert score >= MATCH_THRESHOLD
    # A comma inside one artist's name is kept whole.
    tyler = {"title": "IFHY", "primary_artist": {"name": "Tyler, The Creator"}, "url": "u"}
    assert best_hit(FakeGenius([tyler]), "IFHY (feat. Pharrell)", "Tyler, The Creator, Pharrell Williams")[0] >= MATCH_THRESHOLD
    # Spotify-style " - from ..." / " - Remastered" suffixes are dropped.
    cabin = {"title": "Cabin Song", "primary_artist": {"name": "Billy Strings"}, "url": "u"}
    assert best_hit(FakeGenius([cabin]), "Cabin Song - from The Hunger Games", "Billy Strings")[0] >= MATCH_THRESHOLD
    # A different artist is still rejected.
    other = {"title": "STAY HERE 4 LIFE", "primary_artist": {"name": "Someone Else"}, "url": "u"}
    assert best_hit(FakeGenius([other]), "STAY HERE 4 LIFE", "A$AP Rocky, Brent Faiyaz")[0] < MATCH_THRESHOLD


def test_search_drops_feat_and_ties_prefer_the_original():
    from tmr.lyrics import search_title
    assert search_title("After The Storm (feat. Tyler, The Creator & Bootsy Collins)") == "After The Storm"
    original = {"title": "She's My Collar", "primary_artist": {"name": "Gorillaz"}, "url": "orig"}
    spanish = {"title": "She’s My Collar (Kali Uchis Spanish Special)", "primary_artist": {"name": "Gorillaz"}, "url": "es"}
    assert best_hit(FakeGenius([spanish, original]), "She's My Collar (feat. Kali Uchis)", "Gorillaz, Kali Uchis")[1]["url"] == "orig"
    les = {"title": "L.E.S.", "primary_artist": {"name": "Childish Gambino"}, "url": "u"}
    assert best_hit(FakeGenius([les]), "Les", "Childish Gambino")[0] >= MATCH_THRESHOLD


def test_short_english_lyrics_count_as_english():
    from tmr.lyrics import looks_english
    says_french = lambda text: "fr"  # noqa: E731
    assert looks_english("I can feel it when you hold me close, I know you want me in your hypnosis", says_french)
    assert not looks_english("ma meilleure ennemie tu es la seule que je connais vraiment", says_french)
    assert looks_english("la la la", lambda text: "en")
