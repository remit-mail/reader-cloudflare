import {
  Alert,
  AlertDescription,
  AlertTitle,
  AuthCard,
  Button,
  Card,
  FieldLabel,
  Field as FormField,
  Input,
  type InputProps,
  PasswordInput,
} from "@remit/ui/auth";
import { TriangleAlert } from "@remit/ui/icons";
import { type ReactNode, useState } from "react";
import { reportUrl } from "./api";

export const focusOnMount = (element: HTMLElement | null): void => {
  element?.focus();
};

export const Page = ({
  title,
  wide = false,
  focusTitle = false,
  children,
}: {
  title: string;
  wide?: boolean;
  focusTitle?: boolean;
  children: ReactNode;
}) => {
  const heading = (
    <h1
      className="text-xl font-semibold text-foreground focus:outline-none"
      tabIndex={focusTitle ? -1 : undefined}
      ref={focusTitle ? focusOnMount : undefined}
    >
      {title}
    </h1>
  );
  return (
    <AuthCard className={wide ? "justify-start" : undefined}>
      <p className="pb-4 text-center text-lg font-semibold text-foreground">remit</p>
      {wide ? (
        <div className="flex flex-col gap-6">
          {heading}
          {children}
        </div>
      ) : (
        <Card className="px-6 py-6">
          {heading}
          {children}
        </Card>
      )}
    </AuthCard>
  );
};

export const Muted = ({ children }: { children: ReactNode }) => (
  <p className="text-dense text-muted-foreground">{children}</p>
);

export const Text = ({ children }: { children: ReactNode }) => (
  <p className="text-dense text-foreground">{children}</p>
);

export const TextLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a className="text-dense text-primary underline-offset-2 hover:underline" href={href}>
    {children}
  </a>
);

export const LinkButton = ({ onClick, children }: { onClick: () => void; children: ReactNode }) => (
  <button
    type="button"
    className="self-start text-dense text-primary underline-offset-2 hover:underline"
    onClick={onClick}
  >
    {children}
  </button>
);

export const ReportLink = ({ detail }: { detail: string }) => (
  <a
    className="font-medium underline underline-offset-2"
    href={reportUrl(detail)}
    target="_blank"
    rel="noreferrer"
  >
    Report an issue
  </a>
);

export const Notice = ({
  tone = "info",
  title,
  children,
  report,
}: {
  tone?: "info" | "success" | "warning" | "danger";
  title: string;
  children?: ReactNode;
  report?: string;
}) => (
  <Alert
    variant={tone === "danger" ? "destructive" : "default"}
    role={tone === "info" || tone === "success" ? "status" : "alert"}
    className={tone === "warning" ? "*:[svg]:text-warning" : undefined}
  >
    {tone === "warning" ? <TriangleAlert aria-hidden="true" /> : null}
    <AlertTitle>{title}</AlertTitle>
    {children || report !== undefined ? (
      <AlertDescription>
        {children ? <p>{children}</p> : null}
        {report === undefined ? null : (
          <p>
            <ReportLink detail={report} />
          </p>
        )}
      </AlertDescription>
    ) : null}
  </Alert>
);

export const Failure = ({ message }: { message: string | null }) =>
  message === null ? null : <Notice tone="danger" title={message} report={message} />;

type FieldProps = { id: string; label: string; error?: string | null };

const fieldError = (id: string, error: string | null | undefined) =>
  error ? (
    <p id={`${id}-error`} className="text-xs text-destructive">
      {error}
    </p>
  ) : null;

export const Field = ({ id, label, error, ...input }: FieldProps & InputProps) => (
  <FormField>
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
    <Input
      id={id}
      name={id}
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? `${id}-error` : undefined}
      {...input}
    />
    {fieldError(id, error)}
  </FormField>
);

export const PasswordField = ({
  id,
  label,
  error,
  hint,
  ...input
}: FieldProps & { hint?: string } & Omit<InputProps, "type" | "trailing" | "variant">) => (
  <FormField>
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
    <PasswordInput
      id={id}
      name={id}
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? `${id}-error` : hint ? `${id}-hint` : undefined}
      {...input}
    />
    {fieldError(id, error)}
    {hint && !error ? (
      <p id={`${id}-hint`} className="text-xs text-faint">
        {hint}
      </p>
    ) : null}
  </FormField>
);

export const NEW_PASSWORD_HINT =
  "Use 12 to 128 characters. Spaces and any symbols are fine. A long phrase is easy to remember.";

export const Form = ({
  onSubmit,
  children,
}: {
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  children: ReactNode;
}) => (
  <form className="flex flex-col gap-4" onSubmit={onSubmit}>
    {children}
  </form>
);

export const Submit = ({ children, disabled }: { children: ReactNode; disabled?: boolean }) => (
  <Button type="submit" disabled={disabled} className="w-full">
    {children}
  </Button>
);

const download = (codes: readonly string[]): void => {
  const url = URL.createObjectURL(new Blob([`${codes.join("\n")}\n`], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "remit-backup-codes.txt";
  link.click();
  URL.revokeObjectURL(url);
};

export const BackupCodeList = ({
  codes,
  doneLabel,
  onDone,
}: {
  codes: readonly string[];
  doneLabel: string;
  onDone: () => void;
}) => {
  const [status, setStatus] = useState<string | null>(null);

  const copy = () => {
    navigator.clipboard.writeText(codes.join("\n")).then(
      () => setStatus("Copied"),
      () => setStatus("The codes were not copied. Select them and copy by hand."),
    );
  };

  const save = () => {
    try {
      download(codes);
    } catch {
      setStatus("The file was not saved. Use Copy instead.");
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <ul className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-md bg-muted p-3 font-mono text-dense text-foreground">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="flex items-center gap-2">
        <Button variant="secondary" onClick={copy}>
          Copy
        </Button>
        <Button variant="secondary" onClick={save}>
          Download
        </Button>
        <span role="status" className="text-xs text-muted-foreground">
          {status}
        </span>
      </div>
      <Button onClick={onDone} className="w-full">
        {doneLabel}
      </Button>
    </div>
  );
};
