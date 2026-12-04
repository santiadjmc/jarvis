import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_markdown/flutter_markdown.dart';
import 'package:url_launcher/url_launcher.dart';

import '../theme/jarvis_theme.dart';

/// Opens [href] if it is a web / mail link. Other schemes are ignored.
Future<bool> openLink(String? href) async {
  if (href == null) return false;
  final uri = Uri.tryParse(href.trim());
  if (uri == null || !const {'http', 'https', 'mailto'}.contains(uri.scheme.toLowerCase())) return false;
  try {
    return await launchUrl(uri, mode: LaunchMode.externalApplication);
  } catch (_) {
    return false;
  }
}

/// Assistant markdown with HUD styling, copyable code blocks, tappable links
/// and styled tables (flutter_markdown scrolls wide tables horizontally).
/// Fenced code is split out and rendered by [CodeBlock].
class JarvisMarkdown extends StatelessWidget {
  const JarvisMarkdown({super.key, required this.data, this.onLink = openLink});

  final String data;
  final Future<bool> Function(String? href) onLink;

  @override
  Widget build(BuildContext context) {
    final sheet = MarkdownStyleSheet.fromTheme(Theme.of(context)).copyWith(
      p: JarvisText.body,
      a: const TextStyle(color: JarvisColors.cyan, decoration: TextDecoration.underline, decorationColor: JarvisColors.cyanDim),
      h1: JarvisText.title,
      h2: JarvisText.heading.copyWith(fontSize: 18),
      h3: JarvisText.heading,
      listBullet: JarvisText.body,
      blockquote: JarvisText.body.copyWith(color: JarvisColors.inkMuted),
      blockquoteDecoration: const BoxDecoration(
        border: Border(left: BorderSide(color: JarvisColors.cyanDim, width: 3)),
      ),
      blockquotePadding: const EdgeInsets.only(left: JarvisSpace.md),
      code: const TextStyle(
        color: JarvisColors.cyan,
        backgroundColor: JarvisColors.void_,
        fontFamily: JarvisType.mono,
        fontSize: 13.5,
      ),
      tableHead: JarvisText.label,
      tableBody: JarvisText.body.copyWith(fontSize: 14),
      tableBorder: TableBorder.all(color: JarvisColors.hairline),
      tableCellsPadding: const EdgeInsets.symmetric(horizontal: JarvisSpace.md, vertical: 6),
      tableColumnWidth: const IntrinsicColumnWidth(),
      horizontalRuleDecoration: const BoxDecoration(border: Border(top: BorderSide(color: JarvisColors.hairline))),
    );
    final segments = splitMarkdownSegments(data);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: [
        for (final seg in segments)
          if (seg.isCode)
            CodeBlock(code: seg.text, language: seg.language)
          else
            MarkdownBody(
              data: seg.text,
              selectable: true,
              styleSheet: sheet,
              onTapLink: (text, href, title) => onLink(href),
            ),
      ],
    );
  }
}

/// A run of markdown, or one fenced code block.
class MarkdownSegment {
  const MarkdownSegment.text(this.text)
      : isCode = false,
        language = null;
  const MarkdownSegment.code(this.text, this.language) : isCode = true;

  final String text;
  final bool isCode;
  final String? language;
}

/// Splits [data] at ``` / ~~~ fences so code blocks can be rendered with their
/// own widget (language label, copy button, horizontal scroll). An unclosed
/// fence (mid-stream) is treated as a code block that is still growing.
List<MarkdownSegment> splitMarkdownSegments(String data) {
  final out = <MarkdownSegment>[];
  final text = <String>[];
  final code = <String>[];
  String? fence;
  String? lang;

  void flushText() {
    final t = text.join('\n');
    if (t.trim().isNotEmpty) out.add(MarkdownSegment.text(t));
    text.clear();
  }

  final open = RegExp(r'^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)');
  for (final line in data.split('\n')) {
    if (fence == null) {
      final m = open.firstMatch(line);
      if (m != null) {
        flushText();
        fence = m.group(1)!;
        lang = m.group(2)!.isEmpty ? null : m.group(2);
        continue;
      }
      text.add(line);
    } else {
      final t = line.trim();
      if (t.startsWith(fence[0] * fence.length) && t.replaceAll(fence[0], '').isEmpty) {
        out.add(MarkdownSegment.code(code.join('\n'), lang));
        code.clear();
        fence = null;
        lang = null;
      } else {
        code.add(line);
      }
    }
  }
  if (fence != null) out.add(MarkdownSegment.code(code.join('\n'), lang));
  flushText();
  return out;
}

/// A fenced code block with a language label and a copy button.
class CodeBlock extends StatefulWidget {
  const CodeBlock({super.key, required this.code, this.language});

  final String code;
  final String? language;

  @override
  State<CodeBlock> createState() => _CodeBlockState();
}

class _CodeBlockState extends State<CodeBlock> {
  bool _copied = false;

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: widget.code));
    if (!mounted) return;
    setState(() => _copied = true);
    await Future<void>.delayed(const Duration(seconds: 2));
    if (mounted) setState(() => _copied = false);
  }

  @override
  Widget build(BuildContext context) {
    final lang = widget.language;
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.symmetric(vertical: JarvisSpace.xs),
      decoration: BoxDecoration(
        color: JarvisColors.void_,
        borderRadius: BorderRadius.circular(JarvisRadius.md),
        border: Border.all(color: JarvisColors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.only(left: JarvisSpace.md),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    (lang == null || lang.isEmpty) ? 'code' : lang,
                    style: JarvisText.monoSmall,
                  ),
                ),
                TextButton.icon(
                  onPressed: _copy,
                  style: TextButton.styleFrom(
                    foregroundColor: _copied ? JarvisColors.signal : JarvisColors.inkMuted,
                    minimumSize: const Size(48, 36),
                    padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.sm),
                  ),
                  icon: Icon(_copied ? Icons.check : Icons.copy_rounded, size: 14),
                  label: Text(_copied ? 'Copied' : 'Copy', style: JarvisText.monoSmall.copyWith(color: null)),
                ),
              ],
            ),
          ),
          const Divider(height: 1),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.all(JarvisSpace.md),
            child: SelectableText(
              widget.code,
              style: const TextStyle(fontFamily: JarvisType.mono, fontSize: 13, height: 1.45, color: JarvisColors.ink),
            ),
          ),
        ],
      ),
    );
  }
}
