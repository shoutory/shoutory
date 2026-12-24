/** Where a person can send a link from, each opened in their own app. The names are the apps' own. */
export const SHARE_TARGETS = [
  {
    name: "WhatsApp",
    href: (message: string, link: string) =>
      `https://wa.me/?text=${encodeURIComponent(`${message}\n${link}`)}`,
  },
  {
    name: "Telegram",
    href: (message: string, link: string) =>
      `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(message)}`,
  },
];

/** A mail app breaks a line only at CR LF. */
export const mailHref = (message: string, link: string) =>
  `mailto:?body=${encodeURIComponent(`${message}\r\n${link}`)}`;
