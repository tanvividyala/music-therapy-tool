// Claude's top mood tags for a song (how listeners would describe its feel),
// shown as small pills above the explanation. Renders nothing without tags.
export default function MoodTags({ tags }) {
  if (!tags?.length) return null
  return (
    <ul className="mood-tags" aria-label="Feels">
      {tags.slice(0, 3).map((t) => <li key={t}>{t}</li>)}
    </ul>
  )
}
