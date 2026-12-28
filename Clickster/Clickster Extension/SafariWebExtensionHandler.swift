//
//  SafariWebExtensionHandler.swift
//  Clickster Extension
//
//  Created by David on 12/5/20.
//

import SafariServices

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

	func beginRequest(with context: NSExtensionContext) {
        // Clickster never sends native messages; there is nothing to answer.
        context.completeRequest(returningItems: [], completionHandler: nil)
    }
    
}
