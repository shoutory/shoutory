import type { Ref } from "react";
import {
  TextField as AriaTextField,
  FieldError,
  Input,
  Label,
  Text,
  type TextFieldProps,
} from "react-aria-components";

type Props = Omit<TextFieldProps, "isDisabled" | "isInvalid" | "children"> & {
  label: string;
  testId?: string;
  errorMessage?: string;
  /** What the field asks for, said before anything is typed. */
  description?: string;
  /** A Latin value, such as a server address, that reads left to right even in an Arabic page. */
  ltr?: boolean;
  /** An example of what the field takes, shown only while it is empty; the label still names the field. */
  placeholder?: string;
  inputRef?: Ref<HTMLInputElement>;
  /** The name a check's "Go to field" finds it by. */
  field?: string;
};

const LATIN_TYPES = new Set(["email", "password", "url"]);

export function TextField({
  label,
  testId,
  errorMessage,
  description,
  ltr = false,
  placeholder,
  inputRef,
  field,
  ...rest
}: Props) {
  return (
    <AriaTextField {...rest} isInvalid={errorMessage !== undefined} className="flex flex-col gap-2">
      <Label className="text-sm font-medium">{label}</Label>
      <Input
        ref={inputRef}
        {...(placeholder === undefined ? {} : { placeholder })}
        {...(testId ? { "data-testid": testId } : {})}
        {...(field ? { "data-field": field } : {})}
        // An address, an email, a password or a key is Latin and reads left to right even in an Arabic page.
        {...(ltr || (rest.type !== undefined && LATIN_TYPES.has(rest.type)) ? { dir: "ltr" } : {})}
        className="min-h-10 pointer-coarse:min-h-11 rounded-md border border-border-control bg-surface px-3 text-md placeholder:text-text-muted outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
      />
      {description === undefined ? null : (
        <Text slot="description" className="text-sm text-text-muted">
          {description}
        </Text>
      )}
      <FieldError className="text-sm text-danger">{errorMessage}</FieldError>
    </AriaTextField>
  );
}
