import { type CSSProperties, useId, useState } from "react";

/** A slider with its value beside it. The value can be typed too, also beyond the slider's ends. */
export function Slider({
  label,
  value,
  min,
  max,
  step,
  unit,
  write = String,
  onChange,
  onRelease,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  /** Follows the value, such as `%`. A screen reader says it too. */
  unit: string;
  write?: (value: number) => string;
  /** `isHeld` says that the pointer is still down, so more will follow. */
  onChange: (value: number, isHeld: boolean) => void;
  onRelease: () => void;
}) {
  const id = useId();
  const [isHeld, setIsHeld] = useState(false);
  const [text, setText] = useState<string>();
  const shown = `${write(value)}${unit}`;
  const share = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0;
  const letGo = () => {
    setIsHeld(false);
    onRelease();
  };
  const take = () => {
    const wanted = Number.parseFloat((text ?? "").replace(",", "."));
    setText(undefined);
    if (Number.isFinite(wanted) && write(wanted) !== write(value)) onChange(wanted, false);
    onRelease();
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="slider">
        <input
          id={id}
          type="range"
          {...{ min, max, step }}
          value={value}
          aria-valuetext={shown}
          style={{ "--share": `${share * 100}%` } as CSSProperties}
          onPointerDown={() => setIsHeld(true)}
          onPointerUp={letGo}
          onPointerCancel={letGo}
          onBlur={letGo}
          onChange={(event) => onChange(Number(event.target.value), isHeld)}
        />
        <input
          type="text"
          inputMode="decimal"
          aria-label={`${label}, exact value`}
          value={text ?? shown}
          onFocus={(event) => event.target.select()}
          onChange={(event) => setText(event.target.value)}
          onBlur={() => text !== undefined && take()}
          onKeyDown={(event) => {
            if (event.key === "Enter") take();
            else if (event.key === "Escape") setText(undefined);
          }}
        />
      </div>
    </div>
  );
}
