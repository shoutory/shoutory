import { useLingui } from "@lingui/react/macro";
import { HEX_COLOR } from "@shoutory/core/branding/contrast";
import { useState } from "react";
import {
  Button,
  type Color,
  ColorArea,
  ColorSlider,
  ColorSwatch,
  ColorThumb,
  Dialog,
  DialogTrigger,
  Label,
  Popover,
  parseColor,
  SliderTrack,
} from "react-aria-components";
import { TextField } from "./text-field";

const START = "#1a73e8";
const thumb =
  "size-5 rounded-full border-2 border-white shadow-md outline-offset-2 data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus";

// The typed hex is the value; the picker is a second way to write it. Its own colour is kept while the typed value
// still matches it, so dragging to grey does not lose the hue.
function Picker({ value, onChange }: { value: string; onChange: (hex: string) => void }) {
  const { t } = useLingui();
  const [picked, setPicked] = useState<Color | null>(null);
  const color =
    picked !== null && picked.toString("hex").toLowerCase() === value
      ? picked
      : parseColor(HEX_COLOR.test(value) ? value : START).toFormat("hsb");
  const change = (next: Color) => {
    setPicked(next);
    onChange(next.toString("hex").toLowerCase());
  };
  return (
    <Dialog
      aria-label={t({ id: "ui.colour.picker", message: "Colour picker" })}
      className="flex flex-col gap-4 p-4 outline-none"
    >
      <ColorArea
        colorSpace="hsb"
        xChannel="saturation"
        yChannel="brightness"
        value={color}
        onChange={change}
        aria-label={t({ id: "ui.colour.area", message: "Saturation and brightness" })}
        className="size-48 rounded-md"
      >
        <ColorThumb className={thumb} />
      </ColorArea>
      <ColorSlider colorSpace="hsb" channel="hue" value={color} onChange={change} data-testid="colour-hue">
        <Label className="text-sm font-medium">{t({ id: "ui.colour.hue", message: "Hue" })}</Label>
        <SliderTrack className="relative h-6 w-48 rounded-md">
          <ColorThumb className={`${thumb} top-1/2`} />
        </SliderTrack>
      </ColorSlider>
    </Dialog>
  );
}

export function ColourField({
  label,
  name,
  testId,
  placeholder,
  value,
  onChange,
  errorMessage,
}: {
  label: string;
  name: string;
  testId: string;
  placeholder: string;
  value: string;
  onChange: (hex: string) => void;
  errorMessage?: string;
}) {
  const { t } = useLingui();
  return (
    <div className="flex items-start gap-2">
      <div className="min-w-0 flex-1">
        <TextField
          label={label}
          name={name}
          testId={testId}
          placeholder={placeholder}
          ltr
          value={value}
          onChange={onChange}
          {...(errorMessage === undefined ? {} : { errorMessage })}
        />
      </div>
      <DialogTrigger>
        <Button
          data-testid={`${testId}-picker`}
          aria-label={t({ id: "ui.colour.open", message: `Pick a colour: ${label}` })}
          className="mt-7 flex size-10 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-md border border-border-control bg-surface outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
        >
          {HEX_COLOR.test(value) ? (
            <ColorSwatch color={value} className="size-6 rounded-sm" />
          ) : (
            <span
              aria-hidden="true"
              className="size-6 rounded-sm border border-dashed border-border-control"
            />
          )}
        </Button>
        <Popover placement="bottom start" className="rounded-md border border-border bg-surface shadow-lg">
          <Picker value={value} onChange={onChange} />
        </Popover>
      </DialogTrigger>
    </div>
  );
}
