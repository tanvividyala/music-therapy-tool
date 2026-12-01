// FR-2 / FR-6: wellbeing items answered on a 1-10 slider (1 = No, 10 = Yes).
// Shared by the questionnaire (question 2) and the pilot debrief.
import { WELLBEING_ITEMS, WELLBEING_SCALE } from '../config.js'

const { min, max, initial, minLabel, maxLabel } = WELLBEING_SCALE

export const initialWellbeing = () => WELLBEING_ITEMS.map(() => initial)

export default function WellbeingSliders({ value, onChange }) {
  return WELLBEING_ITEMS.map((item, i) => (
    <label key={item.id} className="range">
      <span>
        {item.text} <strong className="num">{value[i]}</strong> / {max}
      </span>
      <input
        type="range"
        name={item.id}
        aria-label={item.text}
        min={min}
        max={max}
        value={value[i]}
        onChange={(e) => onChange(value.map((w, j) => (j === i ? Number(e.target.value) : w)))}
      />
      <span className="range-ends" aria-hidden="true">
        <span>{min} · {minLabel}</span>
        <span>{maxLabel} · {max}</span>
      </span>
    </label>
  ))
}
