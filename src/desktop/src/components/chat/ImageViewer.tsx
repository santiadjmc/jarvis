import { Dialog } from "@/components/ui";

export interface ImageViewerProps {
  url: string | null;
  onClose(): void;
}

export function ImageViewer({ url, onClose }: ImageViewerProps) {
  return (
    <Dialog open={url !== null} title="Image" onClose={onClose}>
      {url ? <img className="viewer__image" src={url} alt="Attachment preview" /> : null}
    </Dialog>
  );
}
