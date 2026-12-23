import { Select } from "../../ui/select";
import { useSettingWords } from "../../ui/setting-words";
import { Switch } from "../../ui/switch";
import { TextField } from "../../ui/text-field";
import type { Provider, VariantDoc } from "./composer-data";

type Setting = Provider["settings"][number];
type Value = string | number | boolean;

interface ControlProps {
  setting: Setting;
  value: unknown;
  readOnly: boolean;
  onChange: (value: Value) => void;
}

function Control({ setting, value, readOnly, onChange }: ControlProps) {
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
  return (
    <TextField
      testId={testId}
      label={label}
      value={String(value)}
      isReadOnly={readOnly}
      onChange={onChange}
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
  if (provider.settings.length === 0) return null;
  const set = (setting: Setting, value: Value) => {
    const { [setting.key]: _old, ...rest } = variant.settings;
    onChange(value === setting.default ? rest : { ...rest, [setting.key]: value });
  };
  return (
    <div data-testid="channel-settings" className="flex flex-col items-start gap-3">
      {provider.settings.map((setting) => (
        <Control
          key={setting.key}
          setting={setting}
          value={variant.settings[setting.key] ?? setting.default}
          readOnly={readOnly}
          onChange={(value) => set(setting, value)}
        />
      ))}
    </div>
  );
}
