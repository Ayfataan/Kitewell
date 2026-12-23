/**
 * Issue #787: one labelled field with its error message linked to the input.
 * Required and invalid states are exposed through native/ARIA attributes.
 */
export default function LabField({
  id,
  label,
  error,
  hint,
  required = false,
  as = "input",
  ...props
}) {
  const errorId = `${id}-error`;
  const hintId = hint ? `${id}-hint` : null;
  const describedBy = [hintId, error ? errorId : null].filter(Boolean).join(" ") || undefined;
  const Element = as;
  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {label}
        {required && <span aria-hidden="true"> *</span>}
      </label>
      {hint && (
        <p className="muted" id={hintId}>
          {hint}
        </p>
      )}
      <Element
        id={id}
        className={as === "textarea" ? undefined : "input"}
        required={required}
        aria-required={required || undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...props}
      />
      {error && (
        <p className="error" id={errorId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
