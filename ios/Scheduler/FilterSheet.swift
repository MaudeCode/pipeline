import SwiftUI

struct FilterSheet: View {
    let editor: FilterEditor

    var body: some View {
        NavigationStack {
            Form {
                ForEach(editor.state.fields, id: \.key) { field in
                    if let options = field.options {
                        Picker(field.label, selection: editor.value(for: field.key)) {
                            ForEach(options.chunkedByGroup, id: \.first?.value) { group in
                                Section {
                                    ForEach(group, id: \.value) { option in
                                        Text(option.label).tag(option.value)
                                    }
                                } header: {
                                    if let label = group.first?.group { Text(label) }
                                }
                            }
                        }
                        .pickerStyle(.navigationLink)
                    } else {
                        TextField(field.label, text: editor.value(for: field.key), prompt: Text(field.placeholder ?? field.label))
                            .accessibilityLabel(field.label)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                    }
                }
            }
            .navigationTitle(editor.state.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", systemImage: "checkmark", action: editor.close).labelStyle(.iconOnly)
                }
            }
        }
    }
}
