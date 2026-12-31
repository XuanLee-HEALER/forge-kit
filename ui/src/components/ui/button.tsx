import { Button as BaseButton } from "@base-ui/react/button";
import type { ComponentProps } from "react";

/** Shared compact keyboard-accessible control. */
export function Button({ className = "", ...props }: ComponentProps<"button">) {
  return <BaseButton className={`control ${className}`} {...props} />;
}
