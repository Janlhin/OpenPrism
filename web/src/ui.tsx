/** 开关（toggle switch）：与 prototype 同款 peer 样式 */
export function Toggle({
  checked,
  onChange,
  title,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: () => void;
  title?: string;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={onChange}
      className="relative inline-block h-5 w-9 shrink-0 rounded-full disabled:opacity-50"
    >
      <span className={`absolute inset-0 rounded-full transition ${checked ? "bg-accent2" : "bg-ink3"}`} />
      <span
        className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow transition ${checked ? "translate-x-4" : ""}`}
      />
    </button>
  );
}
