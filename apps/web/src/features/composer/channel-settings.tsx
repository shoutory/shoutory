import { useLingui } from "@lingui/react/macro";
import { isWebLink } from "@shoutory/core/content";
import { type ComponentProps, useContext, useRef, useState } from "react";
import { Select } from "../../ui/select";
import { useSettingWords } from "../../ui/setting-words";
import { Switch } from "../../ui/switch";
import { TextArea } from "../../ui/text-area";
import { TextField } from "../../ui/text-field";
import { type Provider, type VariantDoc, variantKey } from "./composer-data";
import { EditLocked } from "./edit-lock";
import { HeldLinks, heldAt } from "./held-links";

type Setting = Provider["settings"][number];
type Value = string | number | boolean;

interface ControlProps {
  setting: Setting;
  place: { channelId: string; variant: string; key: string };
  value: unknown;
  readOnly: boolean;
  onChange: (value: Value) => void;
}

function Control({ setting, place, value, readOnly, onChange }: ControlProps) {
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
  const field = {
    testId,
    label,
    value: String(value),
    isReadOnly: readOnly,
    onChange,
    ...(setting.max_length === undefined ? {} : { maxLength: setting.max_length }),
  };
  if (setting.link) return <LinkField {...field} place={place} />;
  if ((setting.max_length ?? 0) > LONG_TEXT) return <TextArea {...field} />;
  return <TextField {...field} />;
}

// Above this a text is written in an area of several lines.
const LONG_TEXT = 512;
const handsOn = (value: string) => value === "" || isWebLink(value);

/** A save with half an address would be refused: only a whole one, or none, is handed on. */
function LinkField({
  value,
  onChange,
  place,
  ...field
}: Omit<ComponentProps<typeof TextField>, "value" | "onChange"> & {
  place: ControlProps["place"];
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  const { links, hold } = useContext(HeldLinks);
  const [typed, setTyped] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const before = useRef(value);
  const shown = typed ?? links[heldAt(place)]?.text ?? value;
  const bad = !writing && !handsOn(shown);
  return (
    <TextField
      {...field}
      type="url"
      field={`${place.key}:${place.variant}`}
      value={shown}
      onFocus={() => {
        before.current = value;
      }}
      onChange={(next) => {
        setTyped(next);
        setWriting(true);
        hold(place, handsOn(next) ? null : next);
        if (handsOn(next)) onChange(next);
      }}
      onBlur={() => {
        setWriting(false);
        if (typed !== null && handsOn(typed)) setTyped(null);
        // The start of a link was handed on as it was typed; left unfinished, the draft gets its old one back.
        if (!handsOn(shown) && value !== before.current) onChange(before.current);
      }}
      {...(bad
        ? {
            errorMessage: t({
              id: "composer.setting.link_invalid",
              message: "Enter a full link that starts with https:// or http://.",
            }),
          }
        : {})}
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
          value={variant.settings[setting.key] ?? setting.default}
          readOnly={readOnly || (published && !provider.edit_settings.includes(setting.key))}
          onChange={(value) => set(setting, value)}
        />
      ))}
    </div>
  );
}
