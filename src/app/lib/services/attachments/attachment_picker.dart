import 'package:file_picker/file_picker.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';

abstract interface class AttachmentPicker {
  Future<List<XFile>> camera();
  Future<List<XFile>> gallery();
  Future<List<XFile>> files();
}

class PlatformAttachmentPicker implements AttachmentPicker {
  final _images = ImagePicker();

  @override
  Future<List<XFile>> camera() async {
    final shot = await _images.pickImage(source: ImageSource.camera, maxWidth: 2560, maxHeight: 2560, imageQuality: 88);
    return shot == null ? const [] : [shot];
  }

  @override
  Future<List<XFile>> gallery() => _images.pickMultiImage(maxWidth: 2560, maxHeight: 2560, imageQuality: 88, limit: 8);

  @override
  Future<List<XFile>> files() async {
    final picked = await FilePicker.pickFiles();
    return [
      for (final f in picked)
        if (f.path != null) XFile(f.path!, name: f.name),
    ];
  }
}

final attachmentPickerProvider = Provider<AttachmentPicker>((ref) => PlatformAttachmentPicker());
