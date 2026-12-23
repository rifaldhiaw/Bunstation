import { ChoiceGlyph, type ChoiceGlyphName } from "./icons.tsx";

interface ChoiceBase<T extends string> {
  value: T;
  title: string;
  note?: string;
  badge?: string;
  glyph?: ChoiceGlyphName;
}

interface ChoiceCardsProps<T extends string> {
  legend: string;
  name: string;
  value: T;
  options: readonly ChoiceBase<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
}

export function ChoiceCards<T extends string>({
  legend,
  name,
  value,
  options,
  onChange,
  disabled = false,
}: ChoiceCardsProps<T>) {
  return (
    <fieldset className="choices" disabled={disabled}>
      <legend className="field__label">{legend}</legend>
      <div className="choices__grid grid-cols-2 lt-640:grid-cols-1">
        {options.map((option) => (
          <label
            key={option.value}
            className="choice"
            data-selected={option.value === value}
          >
            <input
              className="choice__input"
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              onChange={() => onChange(option.value)}
            />
            {option.glyph !== undefined ? (
              <span className="choice__glyph" aria-hidden="true">
                <ChoiceGlyph name={option.glyph} />
              </span>
            ) : null}
            <span className="choice__body">
              <span className="choice__head">
                <span className="choice__title">{option.title}</span>
                {option.badge !== undefined ? (
                  <span className="choice__badge">{option.badge}</span>
                ) : null}
              </span>
              {option.note !== undefined ? (
                <span className="choice__note">{option.note}</span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

interface ChoicePillsProps<T extends string> {
  legend: string;
  name: string;
  value: T;
  options: readonly ChoiceBase<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  hint?: string;
}

export function ChoicePills<T extends string>({
  legend,
  name,
  value,
  options,
  onChange,
  disabled = false,
  hint,
}: ChoicePillsProps<T>) {
  const selected = options.find((option) => option.value === value);
  return (
    <fieldset className="choice-pills" disabled={disabled}>
      <legend className="field__label">{legend}</legend>
      <div className="choice-pills__row">
        {options.map((option) => (
          <label
            key={option.value}
            className="choice-pill"
            data-selected={option.value === value}
          >
            <input
              className="choice__input"
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              onChange={() => onChange(option.value)}
            />
            {option.glyph !== undefined ? (
              <ChoiceGlyph name={option.glyph} />
            ) : null}
            <span>{option.title}</span>
            {option.badge !== undefined ? (
              <span className="choice__badge">{option.badge}</span>
            ) : null}
          </label>
        ))}
      </div>
      {hint !== undefined ? (
        <span className="field__hint">{hint}</span>
      ) : selected?.note !== undefined ? (
        <span className="field__hint">{selected.note}</span>
      ) : null}
    </fieldset>
  );
}
