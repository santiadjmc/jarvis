import { useEffect, useState } from "react";
import { useImages } from "@/state/context";
import { Icon } from "@/components/ui";

export interface AuthImageProps {
  reference: string;
  mime?: string;
  alt: string;
  className?: string;
  onOpen?(url: string): void;
}

export function AuthImage({ reference, mime, alt, className, onOpen }: AuthImageProps) {
  const images = useImages();
  const [state, setState] = useState<{ ref: string; url: string | null; failed: boolean }>({
    ref: reference,
    url: null,
    failed: false,
  });

  useEffect(() => {
    let active = true;
    images
      .load(reference, mime)
      .then((url) => {
        if (active) setState({ ref: reference, url, failed: false });
      })
      .catch(() => {
        if (active) setState({ ref: reference, url: null, failed: true });
      });
    return () => {
      active = false;
    };
  }, [images, reference, mime]);

  const current = state.ref === reference ? state : { url: null, failed: false };
  if (current.failed) {
    return (
      <span className={["auth-image auth-image--failed", className].filter(Boolean).join(" ")}>
        <Icon name="image" size={16} />
        <span>Image unavailable</span>
      </span>
    );
  }
  if (!current.url) {
    return (
      <span
        className={["auth-image auth-image--loading", className].filter(Boolean).join(" ")}
        aria-busy="true"
      />
    );
  }
  const url = current.url;
  return (
    <img
      className={["auth-image", className].filter(Boolean).join(" ")}
      src={url}
      alt={alt}
      draggable={false}
      onClick={onOpen ? () => onOpen(url) : undefined}
    />
  );
}
