import SwiftUI

struct FilterSheet: View {
    let editor: FilterEditor
    @FocusState private var focusedField: String?

    var body: some View {
        NavigationStack {
            Form {
                ForEach(editor.state.fields, id: \.key) { field in
                    if let groups = field.groupedOptions {
                        Picker(field.label, selection: editor.value(for: field.key)) {
                            ForEach(groups, id: \.first?.value) { group in
                                Section {
                                    ForEach(group, id: \.value) { option in
                                        Text(option.label)
                                            .foregroundStyle(Color(.label))
                                            .tag(option.value)
                                    }
                                } header: {
                                    if let label = group.first?.group { Text(label) }
                                }
                            }
                        }
                        .foregroundStyle(Color(.label))
                        .pickerStyle(.navigationLink)
                    } else {
                        let binding = editor.value(for: field.key)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(field.label)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .accessibilityHidden(true)
                            HStack(spacing: 8) {
                                TextField(field.label, text: binding, prompt: Text(field.placeholder ?? field.label))
                                    .accessibilityLabel(field.label)
                                    .foregroundStyle(Color(.label))
                                    .focused($focusedField, equals: field.key)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .submitLabel(.done)
                                    .onSubmit {
                                        editor.flushPendingEdits()
                                        focusedField = nil
                                    }
                                if !binding.wrappedValue.isEmpty {
                                    Button {
                                        binding.wrappedValue = ""
                                        editor.flushPendingEdits()
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .foregroundStyle(.secondary)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Clear \(field.label)")
                                }
                            }
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color(.systemGroupedBackground))
            .navigationTitle(editor.state.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", systemImage: "checkmark", action: editor.close).labelStyle(.iconOnly)
                }
            }
        }
        .background(Color(.systemGroupedBackground))
    }
}
