// FR-2 / FR-6: wellbeing items, scored 1-10 (1 = No, 10 = Yes). Most are
// sliders; items with kind 'yesno' are a plain Yes / No choice (No = 1,
// Yes = 10) that starts unanswered (null).
// Shared by the questionnaire (question 2) and the shelved pilot debrief.
import { WELLBEING_ITEMS, WELLBEING_SCALE } from '../config.js'

const { min, max, initial, minLabel, maxLabel } = WELLBEING_SCALE

export const initialWellbeing = () => WELLBEING_ITEMS.map((item) => (item.kind === 'yesno' ? null : initial))

/** True once every yes/no item has an answer (sliders always have one). */
export const wellbeingAnswered = (value) => WELLBEING_ITEMS.every((item, i) => item.kind !== 'yesno' || value[i] != null)

export default function WellbeingSliders({ value, onChange }) {
  const set = (i, v) => onChange(value.map((w, j) => (j === i ? v : w)))
  return WELLBEING_ITEMS.map((item, i) =>
    item.kind === 'yesno' ? (
      <div key={item.id} className="choice-row" role="radiogroup" aria-label={item.text}>
        <span className="choice-title">{item.text}</span>
        <div className="chips">
          {[[max, 'Yes'], [min, 'No']].map(([v, label]) => (
            <label key={label} className="chip">
              <input type="radio" className="visually-hidden" name={item.id} value={label.toLowerCase()} checked={value[i] === v} onChange={() => set(i, v)} />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </div>
    ) : (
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
          onChange={(e) => set(i, Number(e.target.value))}
        />
        <span className="range-ends" aria-hidden="true">
          <span>{min} · {minLabel}</span>
          <span>{maxLabel} · {max}</span>
        </span>
      </label>
    ),
  )
}
