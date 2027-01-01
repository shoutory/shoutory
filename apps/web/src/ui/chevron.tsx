import { Icon } from "./icon";

/** A previous or next arrow that points the right way in both text directions. */
export const Chevron = ({ dir }: { dir: "previous" | "next" }) => <Icon name={dir} />;
