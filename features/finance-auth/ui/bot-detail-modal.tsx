"use client";

import { useEffect, useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Group,
  Select,
  Stack,
  Text,
  TextInput,
  Textarea,
  Tooltip,
} from "@mantine/core";
import type { Bot } from "../store/finance-store";
import { getToolLabelKo, normalizeToolCode } from "./tool-labels";
import { FinanceModal } from "./FinanceModal";
import { FINANCE_COMBOBOX_PORTAL_PROPS } from "@/shared/site-layout/modal-root";

export function BotDetailModal({
  bot,
  onClose,
  onUpdated,
  onDeleted,
}: {
  bot: Bot | null;
  onClose: () => void;
  onUpdated: () => void;
  onDeleted?: (botId: string) => void;
}) {
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [status, setStatus] = useState<string>("active");
  const [isUpdating, setIsUpdating] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!bot) {
      setName("");
      setInstructions("");
      setStatus("active");
      return;
    }
    setName(bot.name);
    setInstructions(bot.instructions || "");
    setStatus(bot.status);
  }, [bot]);

  if (!bot) return null;

  const botId = bot.id;
  const isMainBot = bot.template === "main";

  async function handleDelete() {
    setIsDeleting(true);
    setError(null);
    try {
      const response = await fetch(`/api/finance/bots/${botId}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error || "봇 삭제에 실패했습니다.");
        return;
      }
      onDeleted?.(botId);
      onClose();
    } catch {
      setError("네트워크 오류가 발생했습니다.");
    } finally {
      setIsDeleting(false);
      setConfirmDelete(false);
    }
  }

  async function handleUpdate() {
    setIsUpdating(true);
    setError(null);

    try {
      const response = await fetch(`/api/finance/bots/${botId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim() || undefined,
          instructions: instructions.trim() || undefined,
          status,
        }),
        credentials: "same-origin",
      });

      const data = await response.json();

      if (!response.ok) {
        setError(data.error || "봇 수정에 실패했습니다.");
        return;
      }

      onUpdated();
      onClose();
    } catch {
      setError("네트워크 오류가 발생했습니다.");
    } finally {
      setIsUpdating(false);
    }
  }

  return (
    <FinanceModal opened={!!bot} onClose={onClose} title="봇 설정" size="lg" data-testid="bot-detail-modal">
      <Stack gap="md">
        <TextInput
          data-testid="bot-detail-name-input"
          label="봇 이름"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
        />
        <Select
          label="상태"
          data={[
            { value: "active", label: "활성" },
            { value: "paused", label: "일시정지" },
            { value: "archived", label: "보관" },
          ]}
          value={status}
          onChange={(v) => v && setStatus(v)}
          comboboxProps={FINANCE_COMBOBOX_PORTAL_PROPS}
        />
        <Textarea
          data-testid="bot-detail-instructions-input"
          label="지시사항"
          value={instructions}
          onChange={(e) => setInstructions(e.currentTarget.value)}
          autosize
          minRows={3}
          maxRows={8}
        />
        <Group gap="xs" wrap="wrap" data-testid="bot-detail-tools">
          <Text size="sm" fw={500}>사용 가능 도구:</Text>
          {bot.allowedTools.map((tool) => (
            <Tooltip key={tool} label={normalizeToolCode(tool)} withArrow>
              <Badge size="sm" variant="outline" data-testid={`bot-tool-chip-${normalizeToolCode(tool)}`}>
                {getToolLabelKo(tool)}
              </Badge>
            </Tooltip>
          ))}
        </Group>
        <Text size="xs" c="dimmed">
          생성: {new Date(bot.createdAt).toLocaleString("ko-KR")} |
          수정: {new Date(bot.updatedAt).toLocaleString("ko-KR")}
        </Text>
        {error && <Alert color="red">{error}</Alert>}
        {confirmDelete && !isMainBot && (
          <Alert color="red" title="이 봇을 영구 삭제할까요?">
            <Text size="sm">대화 기록은 남을 수 있으나 목록에서 제거됩니다.</Text>
            <Group mt="sm" gap="xs">
              <Button size="xs" variant="default" onClick={() => setConfirmDelete(false)}>
                취소
              </Button>
              <Button size="xs" color="red" onClick={handleDelete} loading={isDeleting}>
                삭제
              </Button>
            </Group>
          </Alert>
        )}
        <Group justify="space-between">
          {!isMainBot ? (
            <Button
              variant="subtle"
              color="red"
              onClick={() => setConfirmDelete(true)}
              disabled={confirmDelete || isDeleting}
              data-testid="bot-detail-delete"
            >
              봇 삭제
            </Button>
          ) : (
            <span />
          )}
          <Group gap="xs">
            <Button variant="subtle" onClick={onClose}>취소</Button>
            <Button onClick={handleUpdate} loading={isUpdating}>저장</Button>
          </Group>
        </Group>
      </Stack>
    </FinanceModal>
  );
}
