enum AlertStatus {
  pending,
  delivered,
  acked,
  snoozed,
  expired,
  expiredUnacked,
  suppressed,
  resolved,
  unknown;

  static AlertStatus parse(String? value) => switch (value) {
        'pending' => pending,
        'delivered' => delivered,
        'acked' => acked,
        'snoozed' => snoozed,
        'expired' => expired,
        'expired_unacked' => expiredUnacked,
        'suppressed' => suppressed,
        'resolved' => resolved,
        _ => unknown,
      };

  bool get closed => this == acked || this == resolved || this == expired || this == suppressed;
}

class AlertSuggestion {
  const AlertSuggestion({required this.id, required this.label});

  final String id;
  final String label;

  factory AlertSuggestion.fromJson(Map<String, dynamic> json) =>
      AlertSuggestion(id: json['id'] as String, label: json['label'] as String);
}

class AlertItem {
  const AlertItem({
    required this.id,
    required this.title,
    required this.body,
    required this.urgency,
    required this.status,
    required this.createdAt,
    this.ackToken,
    this.critical = false,
    this.suggestions = const [],
  });

  final String id;
  final String title;
  final String body;
  final int urgency;
  final AlertStatus status;
  final int createdAt;
  final String? ackToken;
  final bool critical;
  final List<AlertSuggestion> suggestions;

  bool get expiredUnacked => status == AlertStatus.expiredUnacked;

  factory AlertItem.fromJson(Map<String, dynamic> json) => AlertItem(
        id: json['id'] as String,
        title: json['title'] as String,
        body: json['body'] as String? ?? '',
        urgency: (json['urgency'] as num?)?.toInt() ?? 0,
        status: AlertStatus.parse(json['state'] as String?),
        createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
        ackToken: json['ackToken'] as String?,
        critical: json['critical'] as bool? ?? false,
        suggestions: [
          for (final s in (json['suggestions'] as List<dynamic>? ?? const []))
            AlertSuggestion.fromJson(s as Map<String, dynamic>),
        ],
      );

  AlertItem copyWith({AlertStatus? status, String? title, String? body, int? urgency, String? ackToken}) => AlertItem(
        id: id,
        title: title ?? this.title,
        body: body ?? this.body,
        urgency: urgency ?? this.urgency,
        status: status ?? this.status,
        createdAt: createdAt,
        ackToken: ackToken ?? this.ackToken,
        critical: critical,
        suggestions: suggestions,
      );
}

class DigestItem {
  const DigestItem({required this.id, required this.title, required this.urgency});

  final String id;
  final String title;
  final int urgency;

  factory DigestItem.fromJson(Map<String, dynamic> json) => DigestItem(
        id: json['id'] as String,
        title: json['title'] as String,
        urgency: (json['urgency'] as num?)?.toInt() ?? 0,
      );
}

class DigestSuggestion {
  const DigestSuggestion({required this.alertId, required this.alertTitle, required this.suggestionId, required this.label});

  final String alertId;
  final String alertTitle;
  final String suggestionId;
  final String label;

  factory DigestSuggestion.fromJson(Map<String, dynamic> json) => DigestSuggestion(
        alertId: json['alertId'] as String,
        alertTitle: json['alertTitle'] as String,
        suggestionId: json['suggestionId'] as String,
        label: json['label'] as String,
      );
}

class DigestData {
  const DigestData({
    required this.id,
    required this.generatedAt,
    required this.text,
    this.summary,
    this.held = const [],
    this.expiredUnacked = const [],
    this.lowPriority = const [],
    this.suggestions = const [],
    this.failingWatchers = const [],
  });

  final String id;
  final int generatedAt;
  final String text;
  final String? summary;
  final List<DigestItem> held;
  final List<DigestItem> expiredUnacked;
  final List<DigestItem> lowPriority;
  final List<DigestSuggestion> suggestions;
  final List<String> failingWatchers;

  factory DigestData.fromJson(Map<String, dynamic> json) {
    List<T> list<T>(String key, T Function(Map<String, dynamic>) parse) =>
        [for (final e in (json[key] as List<dynamic>? ?? const [])) parse(e as Map<String, dynamic>)];
    final watchers = json['watchers'] as Map<String, dynamic>? ?? const {};
    return DigestData(
      id: json['id'] as String,
      generatedAt: (json['generatedAt'] as num?)?.toInt() ?? 0,
      text: json['text'] as String? ?? '',
      summary: json['summary'] as String?,
      held: list('held', DigestItem.fromJson),
      expiredUnacked: list('expiredUnacked', DigestItem.fromJson),
      lowPriority: list('lowPriority', DigestItem.fromJson),
      suggestions: list('suggestions', DigestSuggestion.fromJson),
      failingWatchers: [
        for (final w in (watchers['failing'] as List<dynamic>? ?? const [])) (w as Map<String, dynamic>)['name'] as String,
      ],
    );
  }
}

Map<String, dynamic> buildAckFrame({
  required String id,
  required String alertId,
  required String action,
  String? ackToken,
  String? suggestionId,
  int? snoozeMs,
}) =>
    {
      'type': 'alert_ack',
      'id': id,
      'ids': [alertId],
      'action': action,
      'snoozeMs': ?snoozeMs,
      'suggestionId': ?suggestionId,
      'ackToken': ?ackToken,
    };

bool isLocalTestAlert(String id) => id.startsWith('local-test-');
