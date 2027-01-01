import type { ReactNode } from "react";
import { Dialog as AriaDialog, Heading, Modal, ModalOverlay } from "react-aria-components";

export function Dialog({
  title,
  children,
  isOpen,
  onOpenChange,
  locked = false,
  role = "dialog",
}: {
  title: ReactNode;
  children: ReactNode;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  /** While work runs inside, neither Escape nor a click outside closes the dialog. */
  locked?: boolean;
  /** `alertdialog` when the dialog asks for an answer before something ends. */
  role?: "dialog" | "alertdialog";
}) {
  return (
    <ModalOverlay
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable={!locked}
      isKeyboardDismissDisabled={locked}
      className="motion-overlay fixed inset-0 z-40 flex items-end justify-center bg-text/40 md:items-center"
    >
      <Modal className="motion-dialog flex max-h-dvh w-full flex-col rounded-t-lg bg-surface p-6 shadow-lg outline-none md:max-w-lg md:rounded-lg">
        <AriaDialog role={role} className="-m-1 flex min-h-0 flex-col gap-5 overflow-y-auto p-1 outline-none">
          <Heading slot="title" className="font-heading text-xl">
            {title}
          </Heading>
          {children}
        </AriaDialog>
      </Modal>
    </ModalOverlay>
  );
}
