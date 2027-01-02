import { useState } from "react";
import { Button } from "./Button";
import { Input } from "./Input";
import { Modal } from "./Modal";

export interface PromptRequest {
  title?: string;
  message: string;
  placeholder?: string;
  defaultValue?: string;
  /** 必填：空白输入不允许提交 */
  required?: boolean;
  confirmLabel?: string;
}

/** 单行文本输入弹窗：替代 window.prompt（放弃原因 / 实验结论） */
export function PromptDialog({
  open,
  options,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  options: PromptRequest;
  onConfirm: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(options.defaultValue ?? "");
  const invalid = options.required === true && value.trim() === "";
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={options.title ?? "请输入"}
      size="sm"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onCancel}>
            取消
          </Button>
          <Button variant="primary" size="sm" disabled={invalid} onClick={() => onConfirm(value.trim())}>
            {options.confirmLabel ?? "确定"}
          </Button>
        </>
      }
    >
      <label className="block">
        <span className="mb-1.5 block text-xs text-ink2">{options.message}</span>
        <Input
          autoFocus
          value={value}
          placeholder={options.placeholder}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && !invalid) onConfirm(value.trim());
          }}
        />
      </label>
    </Modal>
  );
}
