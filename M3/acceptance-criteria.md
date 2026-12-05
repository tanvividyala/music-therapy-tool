# Acceptance Criteria and Evidence (\* to be graded)

We know we met these requirements because these tests that test the requirements passed.

These are the requirements from our latest spec. Each requirement is tested by unit and/or functional tests (UT, FT). All tests are passed.

## Functional Requirements

| **Code** | **Name** | **Description** | **Priority** | **Tests** |
| --- | --- | --- | --- | --- |
| FR-2\* | Mood questionnaire with crisis safeguard | The system will present a questionnaire that records current mood, stress level (1-10), goal state, and session length. If answers meet the distress threshold, it shall show crisis resources (e.g., 988) before generating a playlist.<br>**Verify:** a test response above the threshold returns the crisis screen. | High | UT-1 Distress detection<br>FT-2 Crisis safeguard |
| FR-3\* | Playlist generation | The system will score candidate songs on lyric calmness, BPM and genre match, and order them so the first song matches the user's current mood and the last matches their goal (iso principle). Each song shall include a one-sentence explanation.<br>**Verify:** for a test profile, mood scores change monotonically from start to goal, and every track has a non-empty explanation. | High | UT-2 Calm score<br>UT-3 Iso ordering<br>FT-1 Questionnaire to playlist |
| FR-5\* | Save to Spotify | The system will save the generated playlist to the user's Spotify account on request.<br>**Verify:** the playlist appears in the user's library with the same tracks in the same order. | Medium | FT-3 Save to Spotify |

## Non-Functional Requirements

| **Code** | **Name** | **Description** | **Priority** | **Tests** |
| --- | --- | --- | --- | --- |
| NFR-1\* | Performance | The system will generate a playlist within 60 seconds of questionnaire submission for 95% of requests. | High | FT-1 Questionnaire to playlist |
| NFR-2\* | Privacy | Questionnaire answers and mood ratings will be stored only linked to the user's account, readable only by that user, and never shared with third parties. Only the Spotify scopes the features need shall be requested. | High | FT-3 Save to Spotify |
| NFR-3\* | Safety Disclaimers | Before the first questionnaire, the system will show a disclaimer that it is not a clinical or diagnostic tool, along with where to get professional help. The user must acknowledge it before continuing. | High | FT-1 Questionnaire to playlist<br>FT-2 Crisis safeguard |
