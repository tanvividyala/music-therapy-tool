# How Muiso estimates a song's mood

This document explains how Muiso places each song on the mood grid. Sections 1–5 cover how a song's lyrics become two numbers, `lyric_valence` and `lyric_arousal`, and which research each step is based on. Section 6 covers a second reading of the lyrics by Claude. Section 7 describes the learned mood model that combines all of this with audio features and genre, and section 8 how to check it by hand. It traces to FR-3 (score songs on calming lyrics, BPM and genre) and the Data Models section of the spec.

The code lives in [`notebooks/01_build_catalog.ipynb`](notebooks/01_build_catalog.ipynb) (sections 3–5), [`src/tmr/llm_lyrics.py`](src/tmr/llm_lyrics.py), [`src/tmr/mood_model.py`](src/tmr/mood_model.py) and its browser copy [`frontend/src/logic/mood.js`](frontend/src/logic/mood.js).

**Valence** is how pleasant a feeling is, and **arousal** is how energetic it is. Both run from -1 to +1, the same scale as the mood grid in the questionnaire.

Each step below is marked as either **based on research** or a **design choice** (a decision we made that the team can change).

---

## 1. Getting the lyrics

1. **Search.** We search Genius through the `lyricsgenius` library using the song's title and artist from MuSe. Genius can't be searched by Spotify ID.
2. **Match.** Of the top 10 results, we keep the one whose title and artist best match MuSe. We accept it only if **both** are at least 80% similar after removing punctuation, "feat." credits and bracketed text like "(Remastered)". *Design choice*: the 80% threshold.
3. **Label the outcome.** Each song gets one status:

   | Status | Meaning | Lyric scores |
   |---|---|---|
   | `matched` | Found on Genius with lyrics | Calculated |
   | `matched_no_lyrics` | Found on Genius, but it has no lyrics | NULL (treated as instrumental) |
   | `rejected_match` | Best result was a different song | NULL |
   | `not_found` | No results | NULL |

**Privacy.** The spec says to never store lyric text. Raw lyrics are cached only in `data/raw/lyrics/`, which is gitignored, so the notebook can resume without re-downloading. Lyric text never goes into `catalog.db`, a Parquet file or notebook output. The notebook stops with an error if any saved column looks like it could hold lyrics. Only the derived scores and theme flags are saved.

## 2. Cleaning

Scraped text includes page clutter. We remove the "N Contributors… Lyrics" header line, the trailing "…Embed" text, inserted ad text such as "You might also like", and section labels such as `[Chorus]`.

After cleaning:
- **Fewer than 20 words** → treated as **instrumental**. Its lyric scores are NULL and the song stays in the catalog. *Design choice*: the 20-word cutoff.
- **Not English**, as detected by `langdetect` → the song is dropped. The spec targets English-language songs, and the emotion classifier only reads English.

## 3. Emotion classification

**Model:** [`j-hartmann/emotion-english-distilroberta-base`](https://huggingface.co/j-hartmann/emotion-english-distilroberta-base), a pretrained model that runs locally through Hugging Face `transformers` with no API call.

- It's a fine-tuned version of DistilRoBERTa (Sanh et al., 2019), a smaller and faster version of RoBERTa (Liu et al., 2019).
- It outputs a probability for each of **7 emotions**: Ekman's six basic emotions (anger, disgust, fear, joy, sadness, surprise; Ekman, 1992) plus neutral.
- It was trained on about 20,000 balanced examples from six English datasets of tweets, Reddit posts, student self-reports and TV dialogue. Its evaluation accuracy is **66%**, against 14% for random guessing.
- **It was not trained on song lyrics.** Lyrics are poetic, repetitive and often ironic, so its accuracy on lyrics is probably lower than 66%. We haven't measured it.

**Long lyrics.** The model reads at most 512 tokens (about 350–400 words), so lyrics are split into chunks of 200 words. The 7 probabilities are averaged across chunks, giving one probability set per song. *Design choice*: the chunk size and simple averaging, which gives every part of the song equal weight. A chorus that repeats counts more because it appears more often.

## 4. From emotions to valence and arousal

The classifier gives emotion categories, but the playlist planner needs points on the mood grid. We place each emotion at a fixed point on **Russell's circumplex model of affect** (Russell, 1980). That's the standard two-dimensional model with valence on one axis and arousal on the other, and it's the same model behind the mood grid and the Routes table.

| Emotion | Valence | Arousal | Quadrant |
|---|---|---|---|
| joy | +0.8 | +0.5 | pleasant, energetic |
| surprise | +0.3 | +0.7 | mildly pleasant, very energetic |
| neutral | 0.0 | 0.0 | centre |
| sadness | -0.7 | -0.4 | unpleasant, low energy |
| fear | -0.6 | +0.6 | unpleasant, energetic |
| anger | -0.6 | +0.8 | unpleasant, very energetic |
| disgust | -0.7 | +0.3 | unpleasant, mildly energetic |

*Based on research*: which quadrant each emotion falls in (Russell, 1980). *Design choice*: the exact coordinates.

A song's lyric scores are the probability-weighted average of these points:

```
lyric_valence = Σ  P(emotion) × valence(emotion)
lyric_arousal = Σ  P(emotion) × arousal(emotion)
```

For example, lyrics scored as 70% sadness, 20% neutral and 10% joy get
valence = 0.7(-0.7) + 0.2(0) + 0.1(0.8) = **-0.41** and arousal = 0.7(-0.4) + 0.2(0) + 0.1(0.5) = **-0.23**.

A poor coordinate choice isn't fatal. The learned model in the notebook also receives the 7 raw probabilities, so it can learn around a bad placement, and its results show whether the mapping helps.

## 5. Theme flags

A short keyword list sets `flags` to `self_harm` and/or `substance` (for example "kill myself" or "overdose"). Only the flag names are stored, never the matched words. *Design choice*: this is deliberately crude and easy to audit. It will miss metaphors and can misfire on songs that discourage these behaviours. Claude also sets the same two flags (section 6), and a song is flagged if either one flags it.

## 6. Claude's reading of the lyrics

The emotion classifier reads lyrics like tweets, so it misses irony, metaphor and storytelling (section 3). As a second opinion, Claude (Anthropic's model, `claude-haiku-5-5` by default) reads the whole cleaned lyric and returns:

- `llm_valence` and `llm_arousal`, each from -1 to +1, using the same anchors as the mood grid (for example -0.5 valence is "sad, bitter, anxious" and -0.5 arousal is "calm, wistful, tender");
- `lyric_theme`, what the song is about in at most 8 of Claude's own words, such as "lingering grief after a partner leaves". It's stored but not shown, to keep explanations short;
- `self_harm` and `substance` flags.

Design choices:
- **Only the lyric is sent, never the title or artist.** Otherwise Claude might recall what it knows about a famous song, and MuSe's labels come from the same web tags, which would make Claude look more accurate than it is.
- **No lyric text comes back.** The reply is a fixed JSON shape. A theme that repeats 4 or more consecutive words of the lyric is dropped, and themes are capped at 60 characters.
- **Scores are cached** in `data/raw/llm_lyric_scores.json`, keyed by model and prompt version, so re-running the notebook costs nothing. Scoring the full catalog with Haiku costs about 25 cents. Set `MUISO_LLM_MODEL` to use a different model. Without `ANTHROPIC_API_KEY` the step is skipped and the model runs on the classifier alone.
- **If Claude declines** a lyric (some are violent or explicit), the API retries on a fallback model. If that fails too, the song keeps only the classifier's scores.

**Where this runs.** This per-song reading is used when the notebook builds the catalog, so the catalog's ridge model is trained with it. The live service no longer calls Claude for each of a user's songs (see section 6b). A user's songs are scored by the classifier alone and placed by the ridge trained without Claude's inputs (`mood_model_no_llm`). Songs cached from before this change keep their Claude scores.

In the current run Claude scored all 792 English lyrics with no refusals. It agrees only moderately with the classifier (rank correlation 0.46 for valence, 0.40 for arousal), which is expected: they read lyrics differently. Section 7 shows which reading helps more.

## 6b. Claude's check of the finished playlist

Live, Claude is called **once per playlist**, not once per song (`src/tmr/llm_verify.py`, `/verify-playlist` in `lyrics_api.py`). The pipeline is:

1. **Ridge on the whole library.** Every song from the user's listening gets a mood point from its audio features and genre (no API calls).
2. **DistilRoBERTa on the shortlist.** Songs near the mood path have their Genius lyrics scored by the emotion classifier, and the ridge places them again. The planner orders the playlist.
3. **Claude checks the result.** One Haiku call gets each song's stage (match, shift, settle), mood estimate, audio features and lyrics (cut to 250 words; no title or artist). It returns up to three mood tags and a theme for each song, the self-harm and substance flags, and whether the song **fits** its stage for the goal. It is told to flag only clear mismatches, such as aggressive lyrics in a Calm session's settle stage.
4. **Swap misfits.** Each misfit is replaced, in place, by the unused song nearest its mood point whose distance to the goal lies between its neighbours', so the iso order holds. If the misfit is the first or last song, or nothing fits, the planner runs again without it and keeps the songs Claude approved where it can. The replacements are checked once more. That makes at most **two** Claude calls per playlist.

The check has to finish inside the 60-second budget (NFR-1): lyric scoring stops at 40 s, and no check starts after 56 s. If Claude is offline, out of credits or too slow, the playlist is shown as planned. Lyrics fetched for scoring are kept in memory only, for up to an hour, so the check needn't fetch them again. They are never written to disk.

Why: the per-song calls cost about two Haiku calls for every new song in a user's library, up to 240 per playlist. The check costs one or two calls per playlist, about 10k input tokens each. It also looks at what the per-song scores can't: whether a song makes sense at its point in this session.

## 7. The mood model

`est_valence` and `est_arousal` come from a **ridge regression** trained to predict MuSe's valence and arousal labels (notebook section 5). There's one model, and the earlier hand-weighted rules formula has been removed.

**Inputs**, all of which exist for any song, so the same model can score songs from a user's Spotify listening:

| Group | Inputs |
|---|---|
| Audio (ReccoBeats) | energy, valence, danceability, acousticness, instrumentalness, loudness, speechiness, major/minor mode |
| Lyrics, classifier | `lyric_valence`, `lyric_arousal`, the 7 emotion probabilities |
| Lyrics, Claude | `llm_valence`, `llm_arousal` |
| Genre | one indicator per common genre, plus "other" |

A missing group is filled with zeros, plus a `has_audio`, `has_lyrics` or `has_llm` indicator, so instrumentals and songs without lyrics are still scored. **BPM is not an input.** The spec says BPM counts once, and it already counts through the calm score and the BPM filter.

**Why ridge.** It was compared against a predict-the-average baseline and gradient boosting on 20% of songs held out from training (1,219 songs, 792 with lyrics):

| Model | Arousal rank corr. | Valence rank corr. | Arousal R² | Valence R² |
|---|---|---|---|---|
| Predict-the-average baseline | – | – | 0.00 | 0.00 |
| Gradient boosting | 0.25 | 0.31 | 0.02 | 0.07 |
| Ridge without Claude's scores | 0.30 | 0.38 | 0.07 | 0.13 |
| **Ridge (shipped)** | **0.35** | **0.45** | **0.09** | **0.16** |

Ridge does best on every measure. Claude's scores raise rank correlation by about 0.05 for arousal and 0.07 for valence. Among the strongest standardized weights in the valence model are audio loudness, Claude's valence and audio energy, while Claude's arousal and audio energy are among the strongest in the arousal model. The model still explains only a small share of MuSe's variation, partly because MuSe is noisy (section 9).

Ridge also has a practical advantage: it's a linear formula. The notebook exports its coefficients to `catalog.json` (`meta.mood_model`), and `frontend/src/logic/mood.js` applies them in the browser, so a user's own songs are scored with exactly the same model as the catalog. A test checks that the exported numbers reproduce the fitted model.

**Catalog estimates are out-of-fold.** Each catalog song is scored by a model trained on the other 80% of songs (5-fold cross-validation), so no song is scored by a model that saw its own label.

**Stretching to the grid.** Raw predictions cluster near the middle of the grid and would never reach route endpoints such as Sleep's arousal of -0.8. They are stretched linearly so their standard deviation is 0.45 around MuSe's mean, then clipped to [-1, 1]. The stretch keeps their ordering.

**Tried and not used: Claude's tags scored the MuSe way** (notebook section 4c). Claude got each song's lyrics and audio features (no title or artist) and gave 5–10 weighted mood tags, as Last.fm listeners would. MuSe's own method then turned them into valence, arousal and dominance: look each tag up in the Warriner et al. (2013) word list and take the weighted average. Haiku tagged 1,218 songs, and 97% of its tags were in the word list. On the same held-out songs:

| Method | Arousal rank corr. | Valence rank corr. |
|---|---|---|
| Claude tags, MuSe's averaging (no training) | 0.30 | 0.32 |
| Ridge (shipped) | 0.35 | 0.45 |
| Ridge plus the tag scores as extra inputs | 0.36 | 0.44 |

On their own, the tags are clearly weaker than the shipped model, and as extra inputs they add nothing beyond noise. The likely reason is the word-list step: each word was rated on its own, with no music, so squeezing Claude's judgment of a whole song into a few words and averaging them loses information that Claude's direct scores keep. The tags are still readable, so the top three (`mood_tags`) are shown as small labels above each song's explanation, for example `melancholy` `dreamy` `lonely`. Live, they come from the playlist check (section 6b).

**In the calm score** (`tmr.scoring.calm_score`): `0.3 × lyric_valence` is one of three terms, alongside arousal and tempo. More positive lyrics are treated as more calming. Instrumentals skip this term.

## 8. Next step: check the model by hand

MuSe records how Last.fm users *tag* songs, not how songs affect listeners, so a model can match MuSe better and still order a playlist worse. A listening check:

1. **One playlist per goal.** For each goal (Calm, Focus, Sleep, Uplift, Release), submit the goal's typical start mood from the Routes table with a 30-minute session.
2. **Listen to the endpoints first.** Does the first track match the starting mood, and does the last one match the goal?
3. **Judge the path.** Does the playlist move steadily from start to goal (the iso principle), or does it jump around?
4. **Read the tags.** Do each song's mood tags match how it feels?
5. **Record each judgment** in a simple sheet: goal, tracks that felt misplaced, and an overall rating from 1 to 5. Ideally two or more teammates rate on their own.
6. **Optional outside check.** Moodify's 1,200 playlist-labeled songs (sad, happy, energetic, calm) give a second set of labels besides MuSe.

## 9. Known limitations and open decisions

- **Lyrics may deserve more weight when they're sad.** Ali & Peynircioğlu (2006) found that lyrics *strengthened* sad and angry emotions but *weakened* happy and calm ones. The linear model can't weight negative lyrics differently from positive ones. A 2024 replication (Ma et al., *Musicae Scientiae*) is worth checking first.
- **The classifier wasn't trained on lyrics** (section 3). Claude's reading (section 6) covers some of this, but Claude's scores aren't validated against human ratings of lyrics either.
- **Sadness is mapped to low arousal** in the classifier's coordinates, so sad lyrics pull its arousal down. That fits wistful songs but not anguished ones. Claude rates arousal directly.
- **Genius coverage is uneven.** Niche, older and non-English songs are found less often, and their estimates rely on audio and genre alone.
- **Genre names may not transfer** from MuSe's genre tags to Spotify's.
- **MuSe is the only check.** MuSe labels describe how Last.fm users tag songs, not how songs affect listeners (Akiki & Burghardt, 2021), and they skew toward popular Western music.

---

## References

- Akiki, C., & Burghardt, M. (2021). MuSe: The Musical Sentiment Dataset. *Journal of Open Humanities Data, 7.* https://doi.org/10.5334/johd.33
- Ali, S. O., & Peynircioğlu, Z. F. (2006). Songs and emotions: Are lyrics and melodies equal partners? *Psychology of Music, 34*(4), 511–534. https://doi.org/10.1177/0305735606067168
- Ekman, P. (1992). An argument for basic emotions. *Cognition and Emotion, 6*(3–4), 169–200.
- Hartmann, J. (2022). *Emotion English DistilRoBERTa-base* [model]. Hugging Face. https://huggingface.co/j-hartmann/emotion-english-distilroberta-base
- Hu, X., & Downie, J. S. (2010). When lyrics outperform audio for music mood classification: A feature analysis. *Proceedings of the 11th International Society for Music Information Retrieval Conference (ISMIR)*, 619–624. https://dblp.uni-trier.de/rec/conf/ismir/HuD10.html
- Liu, Y., et al. (2019). RoBERTa: A robustly optimized BERT pretraining approach. arXiv:1907.11692.
- Ma, et al. (2024). Lyrics and melodies: Do both affect emotions equally? A replication and extension of Ali and Peynircioğlu (2006). *Musicae Scientiae.* https://repository.lsu.edu/psychology_pubs/2339
- Multi-modality in music: Predicting emotion in music from high-level audio features and lyrics (2023). arXiv:2302.13321. https://arxiv.org/abs/2302.13321
- Russell, J. A. (1980). A circumplex model of affect. *Journal of Personality and Social Psychology, 39*(6), 1161–1178.
- Sanh, V., Debut, L., Chaumond, J., & Wolf, T. (2019). DistilBERT, a distilled version of BERT: smaller, faster, cheaper and lighter. arXiv:1910.01108.
- Validating Spotify's "Valence", "Energy", and "Danceability" audio features for music psychology research (preprint). PsyArXiv. https://doi.org/10.31234/osf.io/8gfzw
