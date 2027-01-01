import { useLingui } from "@lingui/react/macro";
import { isWebLink, settingExcess } from "@shoutory/core/content";
import { useContext, useRef, useState } from "react";
import { Select } from "../../ui/select";
import { useSettingWords } from "../../ui/setting-words";
import { Switch } from "../../ui/switch";
import { TextArea } from "../../ui/text-area";
import { TextField } from "../../ui/text-field";
import { type Provider, type VariantDoc, variantKey } from "./composer-data";
import { EditLocked } from "./edit-lock";
import { type Fault, HeldLinks, heldAt } from "./held-links";

type Setting = Provider["settings"][number];
type Value = string | number | boolean;

interface ControlProps {
  setting: Setting;
  place: { channelId: string; variant: string; key: string };
  counting: Provider["counting"];
  value: unknown;
  readOnly: boolean;
  onChange: (value: Value) => void;
}

function Control({ setting, place, counting, value, readOnly, onChange }: ControlProps) {
  const words = useSettingWords();
  const { key, type, allowed } = setting;
  const label = words.name(key) ?? key;
  const testId = `setting-${key}`;
  if (type === "boolean") {
    return (
      <div data-testid={testId}>
        <Switch label={label} isSelected={value === true} onChange={onChange} unavailable={readOnly} />
      </div>
    );
  }
  if (allowed !== null) {
    return (
      <Select
        label={label}
        testId={testId}
        value={String(value)}
        options={allowed.map((one) => ({ value: one, label: words.value(key, one) ?? one }))}
        onChange={onChange}
        unavailable={readOnly}
      />
    );
  }
  const field = { testId, label, value: String(value), isReadOnly: readOnly, onChange };
  const { max_length: max, link = false } = setting;
  // No input is cut short: a text the network would refuse stays on screen, whole, until it is mended.
  const fault = (text: string): Fault | undefined => {
    const over = max === undefined ? undefined : settingExcess(text, { max, counting });
    if (over) return { reason: "setting_too_long", over: over.actual - over.limit };
    return link && text !== "" && !isWebLink(text) ? { reason: "link_invalid" } : undefined;
  };
  if (max === undefined && !link) return <TextField {...field} />;
  return (
    <HeldField {...field} place={place} fault={fault} link={link} long={!link && (max ?? 0) > LONG_TEXT} />
  );
}

// Above this a text is written in an area of several lines.
const LONG_TEXT = 512;

interface HeldProps {
  testId: string;
  label: string;
  isReadOnly: boolean;
  value: string;
  onChange: (value: string) => void;
  place: ControlProps["place"];
  fault: (text: string) => Fault | undefined;
  link: boolean;
  long: boolean;
}

// What the field says of its text. A link being written is not yet said to be none.
function useFaultWords(found: Fault | undefined, writing: boolean): string | undefined {
  const { t } = useLingui();
  if (found?.reason === "setting_too_long") {
    return t({ id: "composer.setting.too_long", message: "This is longer than allowed. Shorten it." });
  }
  return found === undefined || writing
    ? undefined
    : t({
        id: "composer.setting.link_invalid",
        message: "Enter a full link that starts with https:// or http://.",
      });
}

/** A save with a text the network refuses would fail: only one it takes is handed on. */
function HeldField({ value, onChange, place, fault, link, long, ...field }: HeldProps) {
  const { links, hold } = useContext(HeldLinks);
  const [typed, setTyped] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const before = useRef(value);
  const shown = typed ?? links[heldAt(place)]?.text ?? value;
  const errorMessage = useFaultWords(fault(shown), writing);
  const Field = long ? TextArea : TextField;
  return (
    <Field
      {...field}
      {...(link ? { type: "url" } : {})}
      field={`${place.key}:${place.variant}`}
      value={shown}
      onFocus={() => {
        before.current = value;
      }}
      onChange={(next) => {
        const found = fault(next);
        setTyped(next);
        setWriting(true);
        hold(place, found ? next : null, found);
        if (!found) onChange(next);
      }}
      onBlur={() => {
        setWriting(false);
        if (typed !== null && !fault(typed)) setTyped(null);
        // What fitted on the way was handed on as it was typed; left unfinished, the draft gets its old text back.
        if (fault(shown) && value !== before.current) onChange(before.current);
      }}
      {...(errorMessage === undefined ? {} : { errorMessage })}
    />
  );
}

/** The settings the channel's network declares, each drawn by its type; a default is not stored. */
export function ChannelSettings({
  variant,
  provider,
  readOnly,
  onChange,
}: {
  variant: VariantDoc;
  provider: Provider;
  readOnly: boolean;
  onChange: (settings: VariantDoc["settings"]) => void;
}) {
  const published = useContext(EditLocked);
  if (provider.settings.length === 0) return null;
  const set = (setting: Setting, value: Value) => {
    const { [setting.key]: _old, ...rest } = variant.settings;
    onChange(value === setting.default ? rest : { ...rest, [setting.key]: value });
  };
  return (
    <div data-testid="channel-settings" className="flex flex-col items-start gap-3">
      {provider.settings.map((setting) => (
        <Control
          // Another channel's or language's field starts over: what is typed here belongs to this one.
          key={`${variantKey(variant)} ${setting.key}`}
          place={{ channelId: variant.channelId, variant: variantKey(variant), key: setting.key }}
          setting={setting}
          counting={provider.counting}
          value={variant.settings[setting.key] ?? setting.default}
          readOnly={readOnly || (published && !provider.edit_settings.includes(setting.key))}
          onChange={(value) => set(setting, value)}
        />
      ))}
    </div>
  );
}
